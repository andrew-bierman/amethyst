import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.ts";
import { type CliIo, EXIT, runCli } from "../../tools/cli/commands.ts";

const workerFetch: typeof fetch = async (input, init) => {
  const context = createExecutionContext();
  const response = await worker.fetch(new Request(input, init), env, context);
  await waitOnExecutionContext(context);
  return response;
};

async function credentials(label: string): Promise<Record<string, string>> {
  const agentId = `cli-${label}-${crypto.randomUUID()}`;
  const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "CLI test");
  if (!minted.ok || !minted.apiKey) throw new Error("credential setup failed");
  return {
    AMETHYST_URL: "https://worker.example",
    AMETHYST_AGENT_ID: agentId,
    AMETHYST_API_KEY: minted.apiKey,
  };
}

/** Runs one CLI invocation against in-memory files and captured output. */
async function run(
  argv: string[],
  options: { env?: Record<string, string>; files?: Map<string, string>; fetch?: typeof fetch } = {},
) {
  const files = options.files ?? new Map<string, string>();
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    env: options.env ?? {},
    fetch: options.fetch ?? workerFetch,
    async readFile(path) {
      const contents = files.get(path);
      if (contents === undefined) throw new Error("ENOENT");
      return contents;
    },
    async writeFile(path, contents) {
      files.set(path, contents);
    },
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const exitCode = await runCli(argv, io);
  return { exitCode, stdout, stderr, files };
}

const PLAN = `# Rollout plan

Ship behind a flag.

## Goals

Keep Markdown portable.

### Exclusions

No rich text.

## Commands

\`\`\`sh
## not a heading
bun run check
\`\`\`
`;

const EXPORTED_PLAN = `## Overview

${PLAN.slice(PLAN.indexOf("Ship"))}`;

const offline: typeof fetch = async () => {
  throw new TypeError("offline");
};

describe("amethyst CLI", () => {
  it("round-trips a Markdown file through import and export", async () => {
    const agent = await credentials("round-trip");
    const files = new Map([["plan.md", PLAN]]);

    const imported = await run(["import", "plan.md"], { env: agent, files });
    expect(imported.exitCode).toBe(EXIT.ok);
    expect(imported.stderr).toBe("applied\tOverview\napplied\tGoals\napplied\tCommands\n");
    const docId = imported.stdout.trim();

    const documents = await run(["docs"], { env: agent });
    expect(documents.stdout).toBe(`${docId}\tRollout plan\n`);
    const sections = await run(["sections", docId], { env: agent });
    expect(sections.stdout.match(/\t.*/g)).toEqual(["\tOverview", "\tGoals", "\tCommands"]);

    const exported = await run(["export", docId], { env: agent });
    expect(exported.exitCode).toBe(EXIT.ok);
    expect(exported.stdout).toBe(EXPORTED_PLAN);
    expect(exported.stderr).toMatch(/^revision rev_\S+\n$/);

    const toFile = await run(["export", docId, "-o", "out.md", "--json"], { env: agent, files });
    expect(files.get("out.md")).toBe(EXPORTED_PLAN);
    const metadata = JSON.parse(toFile.stdout);
    expect(metadata).toMatchObject({ docId, output: "out.md" });
    expect(exported.stderr).toBe(`revision ${metadata.revision}\n`);
    expect(metadata).not.toHaveProperty("markdown");
  });

  it("resumes an interrupted import without duplicating or overwriting sections", async () => {
    const agent = await credentials("resume");
    const files = new Map([["plan.md", PLAN]]);
    let creations = 0;
    const interrupted: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/sections")) {
        creations += 1;
        if (creations === 3) throw new TypeError("offline");
      }
      return workerFetch(input, init);
    };
    const argv = ["import", "plan.md", "--operation-id", `resume-${crypto.randomUUID()}`];

    const first = await run(argv, { env: agent, files, fetch: interrupted });
    expect(first.exitCode).toBe(EXIT.unavailable);
    expect(first.stdout).toBe("");
    expect(first.stderr).toContain("Import stopped after 2 of 3 sections.");
    expect(first.stderr).toContain(`Resume with --operation-id ${argv[3]}`);

    const second = await run(argv, { env: agent, files });
    expect(second.exitCode).toBe(EXIT.ok);
    expect(second.stderr).toBe("existing\tOverview\nexisting\tGoals\napplied\tCommands\n");
    const exported = await run(["export", second.stdout.trim()], { env: agent });
    expect(exported.stdout).toBe(EXPORTED_PLAN);

    files.set("plan.md", "# Rollout plan\n\n## Different\n\nText\n");
    const mismatched = await run(argv, { env: agent, files });
    expect(mismatched.exitCode).toBe(EXIT.conflict);
    expect(mismatched.stderr).toContain("do not match this file");
  });

  it("reports sections whose update was not applied", async () => {
    const agent = await credentials("conflict");
    const conflicting: typeof fetch = async (input, init) =>
      init?.method === "PUT"
        ? Response.json({
            data: {
              status: "conflict",
              code: "overlapping_changes",
              recovery: "re_read_and_retry",
              message: "The section changed.",
              markdown: "Someone else's text.",
              baseVersion: "AA==",
            },
          })
        : workerFetch(input, init);
    const result = await run(["import", "plan.md", "--title", "Renamed", "--json"], {
      env: agent,
      files: new Map([["plan.md", "# Plan\n\n## One\n\nText\n\n## Two\n"]]),
      fetch: conflicting,
    });
    expect(result.exitCode).toBe(EXIT.conflict);
    expect(JSON.parse(result.stdout)).toMatchObject({
      title: "Renamed",
      sections: [
        { title: "One", status: "conflict" },
        { title: "Two", status: "empty" },
      ],
    });
    expect(result.stderr).toContain("1 section(s) were not written because their content changed: One");
  });

  it("validates the source before creating anything", async () => {
    const agent = await credentials("source");
    const files = new Map([
      ["untitled.md", "## One\n\nText\n"],
      ["empty.md", "\n"],
      ["long.md", `# Plan\n\n## ${"x".repeat(501)}\n`],
    ]);
    const options = { env: agent, files, fetch: offline };
    expect(await run(["import", "untitled.md"], options)).toMatchObject({
      exitCode: EXIT.usage,
      stderr: expect.stringContaining("pass --title"),
    });
    expect((await run(["import", "empty.md"], options)).exitCode).toBe(EXIT.rejected);
    expect((await run(["import", "long.md"], options)).exitCode).toBe(EXIT.rejected);
    expect(await run(["import", "missing.md"], options)).toMatchObject({
      exitCode: EXIT.failure,
      stderr: "amethyst: Could not read missing.md.\n",
    });
  });

  it("does not suggest resuming an import whose document was refused", async () => {
    const agent = await credentials("refused");
    const result = await run(["import", "plan.md", "--operation-id", "not a portable id"], {
      env: agent,
      files: new Map([["plan.md", PLAN]]),
    });
    expect(result.exitCode).toBe(EXIT.rejected);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("(invalid_request)");
    expect(result.stderr).not.toContain("Resume with");
  });

  it("shows claims and presence, and creates browser invites", async () => {
    const agent = await credentials("status");
    const files = new Map([["plan.md", PLAN]]);
    const docId = (await run(["import", "plan.md"], { env: agent, files })).stdout.trim();
    const sections = JSON.parse((await run(["sections", docId, "--json"], { env: agent })).stdout);
    const claimed = await workerFetch(
      `https://worker.example/api/v1/documents/${docId}/sections/${sections[1].sectionId}/claim`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${agent.AMETHYST_API_KEY}`,
          "x-amethyst-agent-id": agent.AMETHYST_AGENT_ID!,
        },
      },
    );
    expect(claimed.status).toBe(200);

    const status = await run(["status", docId], { env: agent });
    expect(status.exitCode).toBe(EXIT.ok);
    expect(status.stdout).toContain(`Claims: 1\n  Goals\t${agent.AMETHYST_AGENT_ID}\tsince `);
    expect(status.stdout).toContain(`  ${agent.AMETHYST_AGENT_ID}\tconnected\t`);

    const invite = await run(["invite", docId, "--role", "editor", "--expires", "30m"], { env: agent });
    expect(invite.exitCode).toBe(EXIT.ok);
    expect(invite.stdout).toMatch(/^\S+\.\S+\n$/);
    expect(invite.stderr).toContain("One-time editor invite, expires ");
  });

  it("names missing credentials and rejects an unusable origin", async () => {
    const missing = await run(["docs"], {
      env: { AMETHYST_URL: "https://worker.example", AMETHYST_API_KEY: " " },
    });
    expect(missing).toMatchObject({
      exitCode: EXIT.usage,
      stdout: "",
      stderr: "amethyst: Missing environment variables: AMETHYST_AGENT_ID, AMETHYST_API_KEY.\n",
    });
    const agent = { AMETHYST_AGENT_ID: "agent", AMETHYST_API_KEY: "secret-key" };
    for (const AMETHYST_URL of ["http://amethyst.example", "https://amethyst.example/api/v1", "nonsense"]) {
      const result = await run(["docs"], { env: { ...agent, AMETHYST_URL } });
      expect(result.exitCode).toBe(EXIT.usage);
      expect(result.stderr).toContain("must be an HTTPS origin");
    }
  });

  it("maps API failures to exit codes without printing the key", async () => {
    const agent = await credentials("errors");
    const notFound = await run(["export", "unknown"], { env: agent });
    expect(notFound).toMatchObject({ exitCode: EXIT.notFound, stdout: "" });
    expect(notFound.stderr).toContain("(resource_not_found)");

    const denied = await run(["docs"], { env: { ...agent, AMETHYST_API_KEY: "wrong-secret" } });
    expect(denied.exitCode).toBe(EXIT.denied);
    expect(denied.stderr).not.toContain("wrong-secret");

    const network = await run(["docs"], { env: agent, fetch: offline });
    expect(network.exitCode).toBe(EXIT.unavailable);
    expect(network.stderr).toContain("may succeed if retried");
    expect(network.stderr).not.toContain(agent.AMETHYST_API_KEY!);
  });

  it("sends the tenant and strips control characters from other participants' text", async () => {
    let request: Request | undefined;
    const result = await run(["docs"], {
      env: {
        AMETHYST_URL: "https://worker.example",
        AMETHYST_AGENT_ID: "agent",
        AMETHYST_API_KEY: "key",
        AMETHYST_TENANT_ID: "engineering-org",
      },
      fetch: async (input, init) => {
        request = new Request(input, init);
        return Response.json({ data: [{ docId: "doc_1", title: "Plan\u001b[2J\nfake" }] });
      },
    });
    expect(request?.headers.get("x-amethyst-tenant-id")).toBe("engineering-org");
    expect(result.stdout).toBe("doc_1\tPlan [2J fake\n");
  });

  it("prints help without credentials", async () => {
    for (const argv of [["--help"], ["help"], ["export", "-h"]]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(EXIT.ok);
      expect(result.stdout).toContain("Usage: amethyst <command>");
    }
  });

  it.each([
    [[], "A command is required."],
    [["publish"], 'Unknown command "publish".'],
    [["toString"], 'Unknown command "toString".'],
    [["export"], '"export" requires <docId>.'],
    [["docs", "extra"], 'Too many arguments for "docs".'],
    [["export", "doc", "--title", "x"], 'Unknown option --title for "export".'],
    [["export", "doc", "-o"], "Option --output requires a value."],
    [["import", "plan.md", "--title", "--json"], "Option --title requires a value."],
    [["import", "plan.md", "--title="], "Option --title must not be empty."],
    [["import", "plan.md", "--title=a", "--title=b"], "Option --title was given more than once."],
    [["invite", "doc", "--role", "owner"], "Option --role must be viewer or editor."],
    [["invite", "doc", "--expires", "25h"], "Option --expires must be between"],
    [["invite", "doc", "--expires", "soon"], "Option --expires must be between"],
  ])("rejects invalid arguments %j", async (argv, message) => {
    const result = await run(argv);
    expect(result.exitCode).toBe(EXIT.usage);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });

  it("does not echo the value of an unknown option", async () => {
    const result = await run(["docs", "--api-key=secret-key"]);
    expect(result.exitCode).toBe(EXIT.usage);
    expect(result.stderr).toContain("--api-key");
    expect(result.stderr).not.toContain("secret-key");
  });
});
