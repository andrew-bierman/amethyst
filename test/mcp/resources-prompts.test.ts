import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.ts";

let sequence = 0;

interface ConnectedClient {
  client: Client;
  transport: StreamableHTTPClientTransport;
}

async function connect(agentId: string): Promise<ConnectedClient> {
  const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "resources test");
  if (!minted.ok || !minted.apiKey) throw new Error("credential setup failed");
  const transport = new StreamableHTTPClientTransport(new URL("https://worker.example/mcp"), {
    requestInit: {
      headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${minted.apiKey}` },
    },
    fetch: async (input, init) => {
      const context = createExecutionContext();
      const response = await worker.fetch(new Request(input, init), env, context);
      await waitOnExecutionContext(context);
      return response;
    },
  });
  const client = new Client({ name: "amethyst-resources-evaluation", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

async function disconnect({ client, transport }: ConnectedClient): Promise<void> {
  if (transport.sessionId) await transport.terminateSession();
  await client.close();
}

function payload<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  if (!("content" in result) || !Array.isArray(result.content))
    throw new Error("expected MCP content result");
  const block: unknown = result.content[0];
  if (
    typeof block !== "object" ||
    block === null ||
    !("type" in block) ||
    block.type !== "text" ||
    !("text" in block) ||
    typeof block.text !== "string"
  ) {
    throw new Error("expected MCP text result");
  }
  return JSON.parse(block.text) as T;
}

async function makeDocument(owner: ConnectedClient, title: string) {
  const doc = payload<{ docId: string }>(
    await owner.client.callTool({
      name: "create_document",
      arguments: { title, operationId: `res-${sequence}` },
    }),
  );
  const section = payload<{ sectionId: string }>(
    await owner.client.callTool({
      name: "create_section",
      arguments: { docId: doc.docId, title: "Intro" },
    }),
  );
  return { docId: String(doc.docId), sectionId: String(section.sectionId) };
}

describe("MCP resources and prompts", () => {
  it("lists resource templates and reads document/section resources only for collaborators", async () => {
    sequence += 1;
    const ownerId = `res-owner-${sequence}`;
    const outsiderId = `res-outsider-${sequence}`;
    const owner = await connect(ownerId);
    const outsider = await connect(outsiderId);
    try {
      const { docId, sectionId } = await makeDocument(owner, "Resource doc");
      const templates = await owner.client.listResourceTemplates();
      const uris = templates.resourceTemplates.map((t) => t.uriTemplate);
      expect(uris).toContain("amethyst://documents/{docId}");
      expect(uris).toContain("amethyst://documents/{docId}/sections/{sectionId}");

      const listed = await owner.client.listResources();
      expect(listed.resources.map((r) => r.uri)).toContain(`amethyst://documents/${docId}`);
      expect(listed.resources.map((r) => r.uri)).toContain(
        `amethyst://documents/${docId}/sections/${sectionId}`,
      );

      const docResource = await owner.client.readResource({ uri: `amethyst://documents/${docId}` });
      const docText = docResource.contents[0]!;
      expect(docText?.mimeType).toBe("application/json");
      expect(JSON.parse("text" in docText ? docText.text : "")).toMatchObject({ title: "Resource doc" });

      const sectionResource = await owner.client.readResource({
        uri: `amethyst://documents/${docId}/sections/${sectionId}`,
      });
      expect(sectionResource.contents[0]!.mimeType).toBe("text/markdown");
      expect("text" in sectionResource.contents[0]! ? sectionResource.contents[0]!.text : "").toBe("");

      // Non-collaborator must not read either resource.
      await expect(outsider.client.readResource({ uri: `amethyst://documents/${docId}` })).rejects.toThrow();
      await expect(
        outsider.client.readResource({ uri: `amethyst://documents/${docId}/sections/${sectionId}` }),
      ).rejects.toThrow();
      const outsiderList = await outsider.client.listResources();
      expect(outsiderList.resources.map((r) => r.uri)).not.toContain(`amethyst://documents/${docId}`);
    } finally {
      await Promise.all([disconnect(owner), disconnect(outsider)]);
    }
  });

  it("lists and returns collaborative prompts with their arguments", async () => {
    sequence += 1;
    const connected = await connect(`prompt-agent-${sequence}`);
    try {
      const { prompts } = await connected.client.listPrompts();
      const byName = new Map(prompts.map((p) => [p.name, p]));
      expect(byName.has("review_section")).toBe(true);
      expect(byName.has("edit_section")).toBe(true);
      expect(byName.has("coordinate_document")).toBe(true);
      expect(byName.get("review_section")?.arguments?.map((a) => a.name)).toEqual(
        expect.arrayContaining(["docId", "sectionId"]),
      );

      const result = await connected.client.getPrompt({
        name: "review_section",
        arguments: { docId: "doc-1", sectionId: "sec-1" },
      });
      const first = result.messages[0]!;
      expect(first.role).toBe("user");
      const firstText = "text" in first.content ? first.content.text : "";
      expect(firstText).toContain("doc-1");
      expect(firstText).toContain("sec-1");
      expect(firstText).toContain("read_section");

      const coord = await connected.client.getPrompt({
        name: "coordinate_document",
        arguments: { docId: "doc-9" },
      });
      const coordFirst = coord.messages[0]!;
      expect("text" in coordFirst.content ? coordFirst.content.text : "").toContain("doc-9");
    } finally {
      await disconnect(connected);
    }
  });

  it("subscribe returns promptly when the client cancels instead of waiting the full waitMs", async () => {
    sequence += 1;
    const owner = await connect(`abort-owner-${sequence}`);
    try {
      const { docId, sectionId } = await makeDocument(owner, "Abort doc");
      const controller = new AbortController();
      const started = Date.now();
      const pending = owner.client.callTool(
        { name: "subscribe", arguments: { docId, sectionId, waitMs: 10_000 } },
        undefined,
        { signal: controller.signal },
      );
      setTimeout(() => controller.abort(), 150);
      await expect(pending).rejects.toThrow(/aborted/i);
      expect(Date.now() - started).toBeLessThan(5_000);
      // The session must still be usable after the cancelled long-poll.
      const after = await owner.client.callTool({
        name: "subscribe",
        arguments: { docId, sectionId, waitMs: 100 },
      });
      expect(payload<{ notifications: unknown[] }>(after).notifications).toEqual([]);
    } finally {
      await disconnect(owner);
    }
  });
});
