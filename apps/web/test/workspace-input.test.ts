import { describe, expect, it, vi } from "vitest";
import {
  agentLabel,
  auditReason,
  collaboratorRole,
  createAttempt,
  credentialMode,
  documentTitle,
  IDENTIFIER_PATTERN,
  INITIAL_SECTIONS_LIMIT,
  initialSectionTitles,
  inviteLifetime,
  mcpConfigSnippet,
  portableIdentifier,
  splitSectionLines,
} from "../src/features/workspace/input";

describe("workspace text input", () => {
  it("trims titles and enforces the 500 character contract after trimming", () => {
    expect(documentTitle("  Launch plan ")).toBe("Launch plan");
    expect(documentTitle(` ${"a".repeat(500)} `)).toHaveLength(500);
    expect(() => documentTitle("a".repeat(501))).toThrow("500 characters or fewer");
  });

  it.each(["", "   ", undefined, 42])("rejects the empty or non-text title %s", (value) => {
    expect(() => documentTitle(value)).toThrow("Document title is required.");
  });

  it("requires a bounded audit reason", () => {
    expect(auditReason(" Connect the repo agent ")).toBe("Connect the repo agent");
    expect(() => auditReason(" ")).toThrow("Audit reason is required.");
    expect(() => auditReason("r".repeat(501))).toThrow("500 characters or fewer");
  });
});

describe("workspace identifiers", () => {
  const accepted = ["a", "repo-assistant", "org:agent_1.2", "0abc", "a".repeat(128)];
  const rejected = ["-agent", ".agent", "two words", "agent/1", "agent\nheader", "é", "a".repeat(129)];

  it.each(accepted)("accepts %s", (value) => expect(portableIdentifier(value, "Agent ID")).toBe(value));
  it.each(rejected)("rejects %s", (value) => {
    expect(() => portableIdentifier(value, "Agent ID")).toThrow("Agent ID must");
  });

  it("keeps the HTML pattern equivalent to the validator", () => {
    // Browsers compile `pattern` with the v flag and anchor it.
    const pattern = new RegExp(`^(?:${IDENTIFIER_PATTERN})$`, "v");
    for (const value of accepted) expect(pattern.test(value)).toBe(true);
    for (const value of rejected.filter((candidate) => candidate.length <= 128)) {
      expect(pattern.test(value)).toBe(false);
    }
  });

  it("reserves the browser namespace for server-managed identities", () => {
    expect(() => agentLabel("browser:invite-1")).toThrow("may not start with browser:");
    expect(agentLabel("browser-bot")).toBe("browser-bot");
  });
});

describe("workspace choices", () => {
  it("accepts only assignable roles and known key modes", () => {
    expect(collaboratorRole("editor")).toBe("editor");
    expect(collaboratorRole("viewer")).toBe("viewer");
    expect(() => collaboratorRole("owner")).toThrow("Role must be editor or viewer.");
    expect(credentialMode("existing")).toBe("existing");
    expect(() => credentialMode("rotate")).toThrow("Choose a new or existing agent key.");
  });

  it("bounds invitation lifetime to whole seconds between a minute and a day", () => {
    expect(inviteLifetime(60)).toBe(60);
    expect(inviteLifetime(86_400)).toBe(86_400);
    for (const value of [59, 86_401, 90.5, Number.NaN, "3600"]) {
      expect(() => inviteLifetime(value)).toThrow("between 1 minute and 24 hours");
    }
  });
});

describe("initial sections", () => {
  it("reads one title per line and ignores blank lines", () => {
    expect(splitSectionLines(" Overview \r\n\n  Risks\n")).toEqual(["Overview", "Risks"]);
    expect(splitSectionLines(" \n ")).toEqual([]);
  });

  it("defaults to none and rejects duplicates and oversized lists", () => {
    expect(initialSectionTitles(undefined)).toEqual([]);
    expect(initialSectionTitles([" Overview ", "Risks"])).toEqual(["Overview", "Risks"]);
    expect(() => initialSectionTitles(["Risks", " Risks "])).toThrow("must be unique");
    expect(() => initialSectionTitles("Overview")).toThrow("Initial sections are invalid.");
    expect(() =>
      initialSectionTitles(Array.from({ length: INITIAL_SECTIONS_LIMIT + 1 }, (_, index) => `S${index}`)),
    ).toThrow(`Add at most ${INITIAL_SECTIONS_LIMIT}`);
  });
});

describe("createAttempt", () => {
  it("reuses the operation ID for a retry and replaces it for a different title", () => {
    const randomId = vi.fn().mockReturnValueOnce("one").mockReturnValueOnce("two");
    const first = createAttempt(null, "Plan", randomId);
    expect(first).toEqual({ title: "Plan", operationId: "web-one" });
    expect(createAttempt(first, "Plan", randomId)).toBe(first);
    expect(createAttempt(first, "Other plan", randomId).operationId).toBe("web-two");
  });

  it("generates portable operation IDs by default", () => {
    const { operationId } = createAttempt(null, "Plan");
    expect(portableIdentifier(operationId, "Operation ID")).toBe(operationId);
    expect(createAttempt(null, "Plan").operationId).not.toBe(operationId);
  });
});

describe("mcpConfigSnippet", () => {
  it("names the agent and organization but keeps the key a placeholder", () => {
    const snippet = JSON.parse(mcpConfigSnippet("repo-assistant", "org-1"));
    expect(snippet.mcpServers.amethyst.headers).toEqual({
      Authorization: "Bearer <key>",
      "x-amethyst-agent-id": "repo-assistant",
      "x-amethyst-tenant-id": "org-1",
    });
  });
});
