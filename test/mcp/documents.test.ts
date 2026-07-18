import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  addCollaborator,
  createDocument,
  getDocumentMetadata,
  listDocuments,
} from "../../src/mcp/tools/documents.ts";
import { DocumentNotFoundError } from "../../src/mcp/tools/shared.ts";

/**
 * Awaits `promise`, expecting it to reject, and returns the caught error.
 * Same rationale as `document-coordinator-do.test.ts`'s own helper: a
 * rejection crossing a real DO RPC boundary needs its handler attached
 * synchronously under the Workers-pool test harness, and custom Error
 * subclasses thrown locally (not across an RPC boundary) DO survive
 * `instanceof` here since `DocumentNotFoundError` is thrown directly by
 * this module, not proxied through a DO call.
 */
async function expectRejection(promise: Promise<unknown>): Promise<Error> {
  let error: unknown;
  await promise.catch((e: unknown) => {
    error = e;
  });
  expect(error, "expected the promise to reject, but it resolved").toBeInstanceOf(Error);
  return error as Error;
}

let counter = 0;

/**
 * Fresh agent ids per test. Unlike the coordinator/section DOs (which are
 * addressed per-docId and thus naturally isolated per test via a fresh
 * docId), `RegistryDurableObject` is a genuine singleton (always
 * `getByName("global")`) -- so `listDocuments(agentId)` would otherwise
 * accumulate documents created by the SAME literal agent id across
 * different tests in this file.
 */
function freshAgentId(label: string): string {
  counter += 1;
  return `${label}-${counter}`;
}

describe("documents.ts MCP tool handlers (U7)", () => {
  it("createDocument bootstraps the coordinator and registers the document in the registry", async () => {
    const agentA = freshAgentId("agent-a");
    const created = await createDocument(env, "My Document", agentA);
    expect(created.title).toBe("My Document");
    expect(typeof created.docId).toBe("string");

    const metadata = await getDocumentMetadata(env, created.docId, agentA);
    expect(metadata).toEqual({ title: "My Document", sectionCount: 0, collaborators: [agentA] });
  });

  it("listDocuments returns only documents the calling agent has access to", async () => {
    const agentA = freshAgentId("agent-a");
    const agentB = freshAgentId("agent-b");
    const docA = await createDocument(env, "Doc A", agentA);
    const docB = await createDocument(env, "Doc B", agentB);

    const forA = await listDocuments(env, agentA);
    expect(forA).toEqual([{ docId: docA.docId, title: "Doc A" }]);

    const forB = await listDocuments(env, agentB);
    expect(forB).toEqual([{ docId: docB.docId, title: "Doc B" }]);
  });

  it("addCollaborator makes a new agent's list_documents include the document, and get_document_metadata reflect it", async () => {
    const agentA = freshAgentId("agent-a");
    const agentB = freshAgentId("agent-b");
    const doc = await createDocument(env, "Shared", agentA);

    expect(await listDocuments(env, agentB)).toEqual([]);
    await addCollaborator(env, doc.docId, agentB, agentA);

    expect(await listDocuments(env, agentB)).toEqual([{ docId: doc.docId, title: "Shared" }]);
    const metadata = await getDocumentMetadata(env, doc.docId, agentB);
    expect(metadata.collaborators).toEqual([agentA, agentB]);
  });

  it("get_document_metadata on an unknown docId returns a clear DocumentNotFoundError, not a crash", async () => {
    const spy = vi.spyOn(env.DOCUMENT_COORDINATOR_DO, "getByName");
    try {
      const err = await expectRejection(getDocumentMetadata(env, "does-not-exist", freshAgentId("agent-a")));
      expect(err).toBeInstanceOf(DocumentNotFoundError);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("add_collaborator on an unknown docId returns a clear DocumentNotFoundError, not a crash", async () => {
    const err = await expectRejection(
      addCollaborator(env, "does-not-exist", freshAgentId("agent-b"), freshAgentId("agent-a")),
    );
    expect(err).toBeInstanceOf(DocumentNotFoundError);
  });

  it("get_document_metadata rejects an agent who is not a collaborator on a real document", async () => {
    const doc = await createDocument(env, "Private", freshAgentId("agent-a"));
    const err = await expectRejection(getDocumentMetadata(env, doc.docId, "intruder"));
    expect(err.name).toBe("NotCollaboratorError");
  });
});
