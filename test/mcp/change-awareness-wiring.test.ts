/**
 * U7 wires U6's `subscribe`/`getDiffSince` (`src/mcp/tools/change-awareness.ts`)
 * into `AmethystMcpServer` as the `subscribe`/`get_diff_since` MCP tools
 * (`src/mcp/server.ts`), adding an `assertKnownDocument` gate before each
 * call so an unknown docId gets a clear `DocumentNotFoundError` instead of
 * the less specific `NotCollaboratorError` an unregistered docId's
 * always-empty collaborator list would otherwise produce.
 *
 * `test/mcp/tools.test.ts` (U6) already fully covers `subscribe`/
 * `getDiffSince`'s own behavior against a real, registered document. This
 * file covers only the piece U7 adds on top: the known-document gate,
 * exercised the same way documents.ts/sections.ts/coordination.ts's own
 * gate is tested, using the exact same `createDocument`/`createSection`
 * helpers so a real, registered document is available to gate against.
 */

import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getDiffSince, subscribe } from "../../src/mcp/tools/change-awareness.ts";
import { createDocument } from "../../src/mcp/tools/documents.ts";
import { createSection } from "../../src/mcp/tools/sections.ts";
import { assertKnownDocument, DocumentNotFoundError } from "../../src/mcp/tools/shared.ts";
import { expectRejection } from "../support/expect-rejection.ts";

describe("change-awareness tool wiring (U7: assertKnownDocument gate)", () => {
  it("assertKnownDocument passes for a real, registered document, letting subscribe/getDiffSince proceed", async () => {
    const doc = await createDocument(env, "Doc", "agent-a");
    const section = await createSection(env, doc.docId, "Section", undefined, "agent-a");

    await expect(assertKnownDocument(env, doc.docId)).resolves.toBeUndefined();

    const diff = await getDiffSince(
      env,
      doc.docId,
      section.sectionId,
      await subscribeAndClose(doc.docId, section.sectionId),
      "agent-a",
    );
    expect(typeof diff).toBe("string");
  });

  it("assertKnownDocument rejects an unregistered docId with a clear DocumentNotFoundError, before subscribe/getDiffSince would run", async () => {
    const err = await expectRejection(assertKnownDocument(env, "does-not-exist"));
    expect(err).toBeInstanceOf(DocumentNotFoundError);
  });

  it("assertKnownDocument rejects a blank docId with a clear DocumentNotFoundError, without a registry call", async () => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      for (const docId of ["", "   "]) {
        const err = await expectRejection(assertKnownDocument(env, docId));
        expect(err).toBeInstanceOf(DocumentNotFoundError);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  /** Opens then immediately closes a subscription, returning the initial section baseVersion, to exercise both `subscribe` and its cleanup without needing a live update. */
  async function subscribeAndClose(docId: string, sectionId: string): Promise<string> {
    const stream = await subscribe(env, docId, sectionId, "agent-a");
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.return?.();
    const snapshot = await env.DOCUMENT_COORDINATOR_DO.getByName(docId).getSectionContent(
      sectionId,
      "agent-a",
    );
    return snapshot.baseVersion;
  }
});
