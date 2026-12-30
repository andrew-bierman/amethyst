import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AmethystClient } from "../../packages/sdk/src/index.ts";
import {
  ApplicationError,
  type ApplicationErrorCategory,
  executeApplicationOperation,
  toApplicationError,
} from "../../src/application/errors.ts";
import { AmethystApplication, apiKeyCaller } from "../../src/application/operations.ts";
import { OPENAPI_V1 } from "../../src/contracts/openapi.ts";
import {
  type CallerContext,
  type DocumentCapability,
  PUBLIC_OPERATIONS,
  ROLE_CAPABILITIES,
  roleHasCapability,
} from "../../src/contracts/operations.ts";
import worker from "../../src/index.ts";
import type { Env } from "../../src/types.ts";
import { expectRejection } from "../support/expect-rejection.ts";

const operations = Object.entries(PUBLIC_OPERATIONS) as [string, readonly string[]][];
const REST_ALIASES: Record<string, readonly string[]> = {
  // Realtime polling and its WebSocket upgrade are one capability row.
  subscribe_document_events: ["getDocumentEvents", "openDocumentEventStream"],
};

function camelCase(operation: string): string {
  return operation.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function namedError(name: string, message = "sensitive-detail"): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

describe("KTD15 capability parity matrix", () => {
  it("declares a unique, recognized surface set for every public operation", () => {
    const surfaces = new Set(["mcp", "rest", "sdk", "web"]);
    for (const [operation, declared] of operations) {
      expect(declared.length, operation).toBeGreaterThan(0);
      expect(new Set(declared).size, operation).toBe(declared.length);
      for (const surface of declared) expect(surfaces.has(surface), `${operation}:${surface}`).toBe(true);
    }
  });

  it("keeps REST, SDK, web, and MCP surfaces aligned with the checked-in matrix", async () => {
    const paths = OPENAPI_V1.paths as unknown as Record<string, Record<string, { operationId: string }>>;
    const documented = new Set(
      Object.values(paths)
        .flatMap((path) => Object.values(path))
        .map(({ operationId }) => operationId),
    );
    const represented = new Set<string>();
    for (const [operation, declared] of operations) {
      if (declared.includes("rest")) {
        for (const operationId of REST_ALIASES[operation] ?? [camelCase(operation)]) {
          expect(documented.has(operationId), `${operation} -> ${operationId}`).toBe(true);
          represented.add(operationId);
        }
      }
      if (declared.includes("sdk")) {
        expect(
          typeof (AmethystClient.prototype as unknown as Record<string, unknown>)[camelCase(operation)],
          operation,
        ).toBe("function");
      }
      if (declared.includes("web")) expect(declared, operation).toContain("rest");
    }
    expect([...documented].filter((operationId) => !represented.has(operationId))).toEqual([]);

    const agentId = `capability-matrix-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "matrix parity");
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
    const client = new Client({ name: "capability-matrix", version: "1.0.0" });
    await client.connect(transport);
    try {
      const discovered = (await client.listTools()).tools.map(({ name }) => name).sort();
      const mcpMatrix = operations
        .filter(([, declared]) => declared.includes("mcp"))
        .map(([operation]) => operation)
        .sort();
      expect(discovered).toEqual(mcpMatrix);
    } finally {
      if (transport.sessionId) await transport.terminateSession();
      await client.close();
    }
  });

  it("publishes the KTD11 role capability matrix", () => {
    expect(ROLE_CAPABILITIES).toEqual({
      owner: [
        "document:read",
        "document:edit",
        "document:administer",
        "document:delete",
        "document:mark-ready",
        "section:read",
        "section:edit",
        "section:administer",
        "coordination:participate",
      ],
      editor: ["document:read", "document:edit", "section:read", "section:edit", "coordination:participate"],
      viewer: ["document:read", "section:read"],
    });
  });

  it("enforces every role action according to the declared capability matrix", async () => {
    const app = new AmethystApplication(env);
    let sequence = 0;
    for (const role of ["owner", "editor", "viewer"] as const) {
      sequence += 1;
      const documentOwner = apiKeyCaller(`matrix-owner-${sequence}`);
      const actor = role === "owner" ? documentOwner : apiKeyCaller(`matrix-${role}-${sequence}`);
      const transferTarget = apiKeyCaller(`matrix-transfer-${sequence}`);
      const removeTarget = apiKeyCaller(`matrix-remove-${sequence}`);
      const addedTarget = apiKeyCaller(`matrix-added-${sequence}`);
      const doc = await app.createDocument(
        { title: `Role matrix ${role}`, operationId: `matrix-doc-${sequence}` },
        documentOwner,
      );
      if (role !== "owner") {
        await app.addCollaborator({ docId: doc.docId, agentId: actor.principalId, role }, documentOwner);
      }
      await app.addCollaborator(
        { docId: doc.docId, agentId: transferTarget.principalId, role: "editor" },
        documentOwner,
      );
      await app.addCollaborator(
        { docId: doc.docId, agentId: removeTarget.principalId, role: "viewer" },
        documentOwner,
      );
      const section = await app.createSection({ docId: doc.docId, title: "Primary" }, documentOwner);
      const throwaway = await app.createSection({ docId: doc.docId, title: "Throwaway" }, documentOwner);
      const baseline = await app.readSection({ docId: doc.docId, sectionId: section.sectionId }, actor);

      const cases: Array<[string, DocumentCapability, (caller: CallerContext) => Promise<unknown>]> = [
        [
          "read_section",
          "section:read",
          (c) => app.readSection({ docId: doc.docId, sectionId: section.sectionId }, c),
        ],
        [
          "get_diff_since",
          "section:read",
          (c) =>
            app.getDiffSince(
              { docId: doc.docId, sectionId: section.sectionId, baseVersion: baseline.baseVersion },
              c,
            ),
        ],
        [
          "get_markdown_projection",
          "document:read",
          (c) => app.getMarkdownProjection({ docId: doc.docId }, c),
        ],
        [
          "get_document_events",
          "document:read",
          (c) => app.getDocumentEvents({ docId: doc.docId, afterCursor: 0 }, c),
        ],
        [
          "update_section",
          "section:edit",
          (c) =>
            app.updateSection(
              {
                docId: doc.docId,
                sectionId: section.sectionId,
                markdown: "matrix edit",
                baseVersion: baseline.baseVersion,
              },
              c,
            ),
        ],
        [
          "create_section",
          "section:administer",
          (c) => app.createSection({ docId: doc.docId, title: "Created" }, c),
        ],
        [
          "delete_section",
          "section:administer",
          (c) => app.deleteSection({ docId: doc.docId, sectionId: throwaway.sectionId }, c),
        ],
        [
          "claim_section",
          "coordination:participate",
          (c) => app.claimSection({ docId: doc.docId, sectionId: section.sectionId }, c),
        ],
        ["read_claims", "coordination:participate", (c) => app.readClaims({ docId: doc.docId }, c)],
        [
          "get_awareness_state",
          "coordination:participate",
          (c) => app.getAwarenessState({ docId: doc.docId }, c),
        ],
        ["heartbeat", "coordination:participate", (c) => app.heartbeat({ docId: doc.docId }, c)],
        [
          "add_collaborator",
          "document:administer",
          (c) =>
            app.addCollaborator({ docId: doc.docId, agentId: addedTarget.principalId, role: "viewer" }, c),
        ],
        [
          "remove_collaborator",
          "document:administer",
          (c) => app.removeCollaborator({ docId: doc.docId, agentId: removeTarget.principalId }, c),
        ],
        [
          "transfer_ownership",
          "document:administer",
          (c) => app.transferOwnership({ docId: doc.docId, newOwnerAgentId: transferTarget.principalId }, c),
        ],
      ];
      for (const [operation, capability, invoke] of cases) {
        if (roleHasCapability(role, capability)) {
          let failure: unknown;
          await invoke(actor).catch((error: unknown) => {
            failure = error;
          });
          expect(failure, `${role}:${operation}`).toBeUndefined();
        } else {
          const error = await expectRejection(invoke(actor));
          expect(error, `${role}:${operation}`).toMatchObject({ category: "resource_not_found" });
        }
      }
    }
  });
});

describe("application operation audit invariants", () => {
  it("fails realtime operations closed when REALTIME_ENABLED is false or missing", async () => {
    const app = new AmethystApplication(env);
    const owner = apiKeyCaller(`realtime-owner-${Date.now()}`);
    const doc = await app.createDocument(
      { title: "Realtime gate", operationId: `realtime-${Date.now()}` },
      owner,
    );
    const section = await app.createSection({ docId: doc.docId, title: "Scope" }, owner);
    for (const REALTIME_ENABLED of ["false", undefined]) {
      const disabled = new AmethystApplication({ ...env, REALTIME_ENABLED } as unknown as Env);
      for (const operation of [
        () => disabled.getDocumentEvents({ docId: doc.docId, afterCursor: 0 }, owner),
        () => disabled.subscribe({ docId: doc.docId, sectionId: section.sectionId }, owner),
      ]) {
        const error = await expectRejection(operation());
        expect(error).toMatchObject({ category: "service_unavailable", retryable: true });
      }
    }
  });

  it.each<[string, unknown, ApplicationErrorCategory, boolean]>([
    [
      "ApplicationError",
      new ApplicationError("forbidden", "Tenant administrator permission is required."),
      "forbidden",
      false,
    ],
    ["ZodError", new z.ZodError([]), "invalid_request", false],
    ["DocumentNotFoundError", namedError("DocumentNotFoundError"), "resource_not_found", false],
    ["NotCollaboratorError", namedError("NotCollaboratorError"), "resource_not_found", false],
    ["InsufficientCapabilityError", namedError("InsufficientCapabilityError"), "resource_not_found", false],
    ["SectionNotFoundError", namedError("SectionNotFoundError"), "resource_not_found", false],
    ["BaseVersionTooStaleError", namedError("BaseVersionTooStaleError"), "stale_version", true],
    ["OverlappingChangesError", namedError("OverlappingChangesError"), "conflict", true],
    ["MarkdownConflictError", namedError("MarkdownConflictError"), "conflict", true],
    ["ProjectionChangedError", namedError("ProjectionChangedError"), "conflict", true],
    ["DocumentSectionLimitError", namedError("DocumentSectionLimitError"), "limit_exceeded", false],
    ["SectionSizeLimitError", namedError("SectionSizeLimitError"), "limit_exceeded", false],
    ["LastOwnerError", namedError("LastOwnerError"), "conflict", false],
    ["InvalidRoleAssignmentError", namedError("InvalidRoleAssignmentError"), "invalid_request", false],
    ["UnknownError", namedError("UnknownError"), "internal", true],
  ])("maps %s to a content-free transport error", async (_name, error, category, retryable) => {
    const direct = toApplicationError(error);
    const wrapped = await expectRejection(
      executeApplicationOperation(async () => {
        throw error;
      }),
    );
    for (const mapped of [direct, wrapped]) {
      expect(mapped).toMatchObject({ category, retryable });
      expect(mapped.message).not.toContain("sensitive-detail");
    }
  });
});
