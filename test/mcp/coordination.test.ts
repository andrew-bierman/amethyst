import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  claimSection,
  getAwarenessState,
  heartbeat,
  readClaims,
  releaseSection,
} from "../../src/mcp/tools/coordination.ts";
import { createDocument } from "../../src/mcp/tools/documents.ts";
import { createSection, readSection, updateSection } from "../../src/mcp/tools/sections.ts";
import { expectRejection } from "../support/expect-rejection.ts";

describe("coordination.ts MCP tool handlers (U7)", () => {
  it("full lifecycle: create doc/section, claim, read, update, release", async () => {
    const doc = await createDocument(env, "Doc", "agent-a");
    const section = await createSection(env, doc.docId, "Section", undefined, "agent-a");

    await claimSection(env, doc.docId, section.sectionId, "agent-a");
    let claims = await readClaims(env, doc.docId, "agent-a");
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ sectionId: section.sectionId, agentId: "agent-a" });

    const read = await readSection(env, doc.docId, section.sectionId, "agent-a");
    const updated = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "Claimed and edited.",
      read.baseVersion,
      "agent-a",
    );
    expect(updated.markdown).toBe("Claimed and edited.");

    await releaseSection(env, doc.docId, section.sectionId, "agent-a");
    claims = await readClaims(env, doc.docId, "agent-a");
    expect(claims).toEqual([]);
  });

  it("a claim on a section never blocks a concurrent write from another collaborator", async () => {
    const doc = await createDocument(env, "Doc", "agent-a");
    await addCollaboratorDirect(doc.docId, "agent-b");
    const section = await createSection(env, doc.docId, "Section", undefined, "agent-a");

    await claimSection(env, doc.docId, section.sectionId, "agent-a");

    const read = await readSection(env, doc.docId, section.sectionId, "agent-b");
    const updated = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "Written by B.",
      read.baseVersion,
      "agent-b",
    );
    expect(updated.markdown).toBe("Written by B.");

    const claims = await readClaims(env, doc.docId, "agent-a");
    expect(claims[0]).toMatchObject({ agentId: "agent-a" });
  });

  it("heartbeat registers presence, reflected in get_awareness_state", async () => {
    const doc = await createDocument(env, "Doc", "agent-a");
    await heartbeat(env, doc.docId, "agent-a");

    const awareness = await getAwarenessState(env, doc.docId, "agent-a");
    expect(awareness).toHaveLength(1);
    expect(awareness[0]).toMatchObject({ agentId: "agent-a", status: "connected" });
  });

  it("coordination tools reject a non-collaborator on a known document", async () => {
    const doc = await createDocument(env, "Doc", "agent-a");
    const section = await createSection(env, doc.docId, "Section", undefined, "agent-a");

    const claimErr = await expectRejection(claimSection(env, doc.docId, section.sectionId, "intruder"));
    expect(claimErr.name).toBe("NotCollaboratorError");

    const claimsErr = await expectRejection(readClaims(env, doc.docId, "intruder"));
    expect(claimsErr.name).toBe("NotCollaboratorError");

    const awarenessErr = await expectRejection(getAwarenessState(env, doc.docId, "intruder"));
    expect(awarenessErr.name).toBe("NotCollaboratorError");
  });

  it("coordination tools reject a blank docId with a clear DocumentNotFoundError, without a registry call", async () => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      for (const docId of ["", "   "]) {
        const err = await expectRejection(readClaims(env, docId, "agent-a"));
        expect(err.name).toBe("DocumentNotFoundError");
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("coordination tools reject an unknown docId with a clear DocumentNotFoundError, not a crash", async () => {
    const err = await expectRejection(readClaims(env, "does-not-exist", "agent-a"));
    expect(err.name).toBe("DocumentNotFoundError");
  });

  // Local helper: adds a second collaborator via the coordinator directly
  // (bypassing the registry sync in documents.ts's `addCollaborator`, since
  // this file only needs the coordinator-side effect for its scenarios).
  async function addCollaboratorDirect(docId: string, agentId: string): Promise<void> {
    await env.DOCUMENT_COORDINATOR_DO.getByName(docId).addCollaborator(agentId, "agent-a");
  }
});
