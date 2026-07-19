import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { STORAGE_KEY } from "../../src/durable-objects/document-coordinator-do.ts";
import { expectRejection } from "../support/expect-rejection.ts";

let counter = 0;

/** A fresh document id per test, so tests never share persisted DO storage. */
function freshDoc() {
  counter += 1;
  return env.DOCUMENT_COORDINATOR_DO.getByName(`test-doc-${counter}`);
}

describe("DocumentCoordinatorDurableObject", () => {
  describe("section index (R2)", () => {
    it("creating three sections in sequence produces the expected order; listSections returns IDs and titles only", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const s1 = await stub.createSection("Intro", undefined, "agent-a");
      const s2 = await stub.createSection("Body", undefined, "agent-a");
      const s3 = await stub.createSection("Conclusion", undefined, "agent-a");

      const list = await stub.listSections("agent-a");
      expect(list).toEqual([
        { sectionId: s1.sectionId, title: "Intro" },
        { sectionId: s2.sectionId, title: "Body" },
        { sectionId: s3.sectionId, title: "Conclusion" },
      ]);

      // R6: IDs and titles only, never content.
      for (const entry of list) {
        expect(Object.keys(entry).sort()).toEqual(["sectionId", "title"]);
      }
    });

    it("createSection(afterSectionId=X) inserts immediately after X", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const s1 = await stub.createSection("First", undefined, "agent-a");
      const s3 = await stub.createSection("Third", undefined, "agent-a");
      const s2 = await stub.createSection("Second", s1.sectionId, "agent-a");

      const list = await stub.listSections("agent-a");
      expect(list.map((s) => s.sectionId)).toEqual([s1.sectionId, s2.sectionId, s3.sectionId]);
    });

    it("deleting a section removes it from the index", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const s1 = await stub.createSection("Keep", undefined, "agent-a");
      const s2 = await stub.createSection("Remove", undefined, "agent-a");

      await stub.deleteSection(s2.sectionId, "agent-a");

      const list = await stub.listSections("agent-a");
      expect(list).toEqual([{ sectionId: s1.sectionId, title: "Keep" }]);
    });

    it("rejects createSection(afterSectionId) and deleteSection for an unknown sectionId with a typed, clear error", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const afterErr = await expectRejection(stub.createSection("New", "does-not-exist", "agent-a"));
      expect(afterErr.name).toBe("SectionNotFoundError");

      const deleteErr = await expectRejection(stub.deleteSection("does-not-exist", "agent-a"));
      expect(deleteErr.name).toBe("SectionNotFoundError");
    });

    it("allows the exact section-count boundary and rejects the next create without mutation", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const limit = Number(env.MAX_DOCUMENT_SECTIONS);

      for (let index = 0; index < limit; index += 1) {
        await stub.createSection(`Section ${index}`, undefined, "agent-a");
      }
      expect(await stub.listSections("agent-a")).toHaveLength(limit);

      const error = await expectRejection(stub.createSection("Over limit", undefined, "agent-a"));
      expect(error.name).toBe("DocumentSectionLimitError");
      expect((error as Error & { code?: string }).code).toBe("document_section_limit_exceeded");
      expect(error.message).toContain(String(limit));
      expect(await stub.listSections("agent-a")).toHaveLength(limit);
    });
  });

  describe("whole-document projection", () => {
    it("recaptures settled coordinator structure on retry instead of reusing stale order", async () => {
      const stub = freshDoc();
      await stub.initializeDocument("Plan", "agent-a");
      await stub.createSection("First", undefined, "agent-a");
      await runInDurableObject(stub, async (instance, state) => {
        const original = await state.storage.get<{
          title: string;
          collaborators: string[];
          roles: Record<string, "owner" | "editor" | "viewer">;
          sections: Array<{ sectionId: string; title: string; createdAt: number }>;
          claims: Record<string, unknown>;
          presence: Record<string, unknown>;
        }>(STORAGE_KEY);
        if (!original) throw new Error("missing coordinator state");
        const changed = {
          ...original,
          sections: [
            ...original.sections,
            { sectionId: "settled-second", title: "Second", createdAt: Date.now() },
          ],
        };
        let reads = 0;
        const storageRead = vi.spyOn(state.storage, "get").mockImplementation(async () => {
          reads += 1;
          return (reads === 1 ? original : changed) as never;
        });
        try {
          const projection = await instance.getMarkdownProjection("agent-a");
          expect(projection.manifest.map(({ title }) => title)).toEqual(["First", "Second"]);
          expect(projection.markdown).toBe("## First\n\n## Second");
        } finally {
          storageRead.mockRestore();
        }
      });
    });

    it("rechecks read authorization after child reads and leaks no projection after removal", async () => {
      const stub = freshDoc();
      await stub.initializeDocument("Private", "agent-a");
      await stub.createSection("Secret", undefined, "agent-a");
      await stub.addCollaborator("agent-b", "agent-a", "editor");
      await stub.transferOwnership("agent-b", "agent-a");
      await runInDurableObject(stub, async (instance, state) => {
        const original = await state.storage.get<{
          title: string;
          collaborators: string[];
          roles: Record<string, "owner" | "editor" | "viewer">;
          sections: Array<{ sectionId: string; title: string; createdAt: number }>;
          claims: Record<string, unknown>;
          presence: Record<string, unknown>;
        }>(STORAGE_KEY);
        if (!original) throw new Error("missing coordinator state");
        const revoked = {
          ...original,
          collaborators: original.collaborators.filter((agentId) => agentId !== "agent-a"),
          roles: { "agent-b": "owner" as const },
        };
        let reads = 0;
        const storageRead = vi.spyOn(state.storage, "get").mockImplementation(async () => {
          reads += 1;
          return (reads === 1 ? original : revoked) as never;
        });
        try {
          const rejection = await expectRejection(instance.getMarkdownProjection("agent-a"));
          expect(rejection.name).toBe("NotCollaboratorError");
        } finally {
          storageRead.mockRestore();
        }
      });
    });
  });

  describe("metadata (R6)", () => {
    it("getMetadata on a zero-section document returns an empty section list, not an error", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const metadata = await stub.getMetadata("agent-a");
      expect(metadata.sectionCount).toBe(0);
      expect(metadata.collaborators).toEqual(["agent-a"]);
    });

    it("getMetadata reflects title, section count, and the full collaborator list, never section content", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      await stub.setTitle("My Document", "agent-a");
      await stub.addCollaborator("agent-b", "agent-a");
      await stub.createSection("Intro", undefined, "agent-a");

      const metadata = await stub.getMetadata("agent-a");
      expect(metadata).toEqual({
        title: "My Document",
        sectionCount: 1,
        collaborators: ["agent-a", "agent-b"],
      });
    });
  });

  describe("scoped content reads (R5/R6)", () => {
    it("listSections on a 50-section document returns without reading any SectionDO's content", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      for (let i = 0; i < 50; i++) {
        await stub.createSection(`Section ${i}`, undefined, "agent-a");
      }

      const spy = vi.spyOn(env.SECTION_DO, "getByName");
      try {
        const list = await stub.listSections("agent-a");
        expect(list).toHaveLength(50);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("getMetadata on a 50-section document also never touches a SectionDO", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      for (let i = 0; i < 50; i++) {
        await stub.createSection(`Section ${i}`, undefined, "agent-a");
      }

      const spy = vi.spyOn(env.SECTION_DO, "getByName");
      try {
        const metadata = await stub.getMetadata("agent-a");
        expect(metadata.sectionCount).toBe(50);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("getSectionContent/updateSectionContent proxy to the correct SectionDO's content only, sibling sections untouched", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const s1 = await stub.createSection("One", undefined, "agent-a");
      const s2 = await stub.createSection("Two", undefined, "agent-a");

      const initial = await stub.getSectionContent(s1.sectionId, "agent-a");
      await stub.updateSectionContent(s1.sectionId, "Content one.", initial.baseVersion, "agent-a");

      const content = await stub.getSectionContent(s1.sectionId, "agent-a");
      expect(content.markdown).toBe("Content one.");

      // The sibling section is untouched -- proves R5's per-section scoping
      // holds through the coordinator's proxy, not just at the SectionDO level.
      const sibling = await stub.getSectionContent(s2.sectionId, "agent-a");
      expect(sibling.markdown).toBe("");
    });

    it("rejects getSectionContent/updateSectionContent for an unknown sectionId with a typed error", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const readErr = await expectRejection(stub.getSectionContent("does-not-exist", "agent-a"));
      expect(readErr.name).toBe("SectionNotFoundError");

      const writeErr = await expectRejection(
        stub.updateSectionContent("does-not-exist", "x", "irrelevant", "agent-a"),
      );
      expect(writeErr.name).toBe("SectionNotFoundError");
    });
  });

  describe("collaborator enforcement (R15/KTD9)", () => {
    it("rejects a non-collaborator on every method that accepts callerAgentId, before touching any SectionDO", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      const spy = vi.spyOn(env.SECTION_DO, "getByName");
      try {
        const rejections = await Promise.all([
          expectRejection(stub.listSections("intruder")),
          expectRejection(stub.getMetadata("intruder")),
          expectRejection(stub.createSection("New", undefined, "intruder")),
          expectRejection(stub.deleteSection(s1.sectionId, "intruder")),
          expectRejection(stub.getSectionContent(s1.sectionId, "intruder")),
          expectRejection(stub.updateSectionContent(s1.sectionId, "x", "irrelevant", "intruder")),
        ]);

        for (const err of rejections) {
          expect(err.name).toBe("NotCollaboratorError");
        }

        // The single enforcement point: none of the six rejected calls ever
        // reached a SectionDO, including the two (getSectionContent,
        // updateSectionContent) that would otherwise proxy onward.
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }

      // The document's actual state is unaffected by the rejected calls.
      const list = await stub.listSections("agent-a");
      expect(list).toEqual([{ sectionId: s1.sectionId, title: "Section" }]);
    });

    it("a legitimate collaborator's calls succeed and do reach the SectionDO for content operations", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      const spy = vi.spyOn(env.SECTION_DO, "getByName");
      try {
        await stub.getSectionContent(s1.sectionId, "agent-a");
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    it("bootstraps: the first collaborator can add itself to an empty collaborator list", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const metadata = await stub.getMetadata("agent-a");
      expect(metadata.collaborators).toEqual(["agent-a"]);
    });

    it("once a document has a collaborator, a non-collaborator cannot add itself as one", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const err = await expectRejection(stub.addCollaborator("agent-b", "intruder"));
      expect(err.name).toBe("NotCollaboratorError");

      const metadata = await stub.getMetadata("agent-a");
      expect(metadata.collaborators).toEqual(["agent-a"]);
    });

    it("an existing collaborator can add another collaborator", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      await stub.addCollaborator("agent-b", "agent-a");

      const metadata = await stub.getMetadata("agent-b");
      expect(metadata.collaborators).toEqual(["agent-a", "agent-b"]);
    });
  });

  describe("claims (R7/R8)", () => {
    it("claimSection then readClaims shows the claiming agent; releaseSection clears it", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      await stub.claimSection(s1.sectionId, "agent-a");
      let claims = await stub.readClaims("agent-a");
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ sectionId: s1.sectionId, agentId: "agent-a" });
      expect(typeof claims[0]!.claimedAt).toBe("number");

      await stub.releaseSection(s1.sectionId, "agent-a");
      claims = await stub.readClaims("agent-a");
      expect(claims).toEqual([]);
    });

    it("releaseSection on a section with no current claim is a no-op, not an error", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      await stub.releaseSection(s1.sectionId, "agent-a");
      const claims = await stub.readClaims("agent-a");
      expect(claims).toEqual([]);
    });

    it("does not release a claim owned by another collaborator", async () => {
      const stub = freshDoc();
      await stub.initializeDocument("Plan", "agent-a");
      await stub.addCollaborator("agent-b", "agent-a", "editor");
      const section = await stub.createSection("Scope", undefined, "agent-a");
      await stub.claimSection(section.sectionId, "agent-a");
      await stub.releaseSection(section.sectionId, "agent-b");
      expect(await stub.readClaims("agent-a")).toMatchObject([
        { sectionId: section.sectionId, agentId: "agent-a" },
      ]);
    });

    it("claiming an already-claimed section overwrites the prior claim without rejection (R7: signal, not mutex)", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      await stub.addCollaborator("agent-b", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      await stub.claimSection(s1.sectionId, "agent-a");
      // Overwrites agent-a's claim -- must resolve, not reject.
      await stub.claimSection(s1.sectionId, "agent-b");

      const claims = await stub.readClaims("agent-a");
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ sectionId: s1.sectionId, agentId: "agent-b" });
    });

    it("a claim on a section never blocks a concurrent write from another agent (R7)", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      await stub.addCollaborator("agent-b", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      // Agent A claims the section but never writes to it.
      await stub.claimSection(s1.sectionId, "agent-a");

      // Agent B writes directly, without ever claiming it first.
      const initial = await stub.getSectionContent(s1.sectionId, "agent-b");
      const result = await stub.updateSectionContent(
        s1.sectionId,
        "Written by agent-b.",
        initial.baseVersion,
        "agent-b",
      );

      expect(result.markdown).toBe("Written by agent-b.");

      // Agent A's claim is untouched by the write -- proves updateSectionContent
      // never consults `claims` (KTD4).
      const claims = await stub.readClaims("agent-a");
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ sectionId: s1.sectionId, agentId: "agent-a" });
    });

    it("rejects claimSection/releaseSection/readClaims for an unknown sectionId or a non-collaborator", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      const claimNotFound = await expectRejection(stub.claimSection("does-not-exist", "agent-a"));
      expect(claimNotFound.name).toBe("SectionNotFoundError");

      const releaseNotFound = await expectRejection(stub.releaseSection("does-not-exist", "agent-a"));
      expect(releaseNotFound.name).toBe("SectionNotFoundError");

      const claimIntruder = await expectRejection(stub.claimSection(s1.sectionId, "intruder"));
      expect(claimIntruder.name).toBe("NotCollaboratorError");

      const releaseIntruder = await expectRejection(stub.releaseSection(s1.sectionId, "intruder"));
      expect(releaseIntruder.name).toBe("NotCollaboratorError");

      const readClaimsIntruder = await expectRejection(stub.readClaims("intruder"));
      expect(readClaimsIntruder.name).toBe("NotCollaboratorError");
    });
  });

  describe("presence & awareness (R9)", () => {
    it("heartbeat is reflected in getAwarenessState immediately, including the section it has claimed", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      await stub.heartbeat("agent-a");
      await stub.claimSection(s1.sectionId, "agent-a");

      const awareness = await stub.getAwarenessState("agent-a");
      expect(awareness).toHaveLength(1);
      expect(awareness[0]).toMatchObject({
        agentId: "agent-a",
        status: "connected",
        currentSectionId: s1.sectionId,
      });
      expect(typeof awareness[0]!.connectedAt).toBe("number");
      expect(typeof awareness[0]!.lastSeenAt).toBe("number");
    });

    it("currentSectionId is derived from getSectionContent/updateSectionContent activity, not a separately-reported field", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      const s1 = await stub.createSection("Section", undefined, "agent-a");

      await stub.getSectionContent(s1.sectionId, "agent-a");

      const awareness = await stub.getAwarenessState("agent-a");
      expect(awareness[0]).toMatchObject({
        agentId: "agent-a",
        currentSectionId: s1.sectionId,
      });
    });

    it("rejects heartbeat/getAwarenessState for a non-collaborator", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      const heartbeatErr = await expectRejection(stub.heartbeat("intruder"));
      expect(heartbeatErr.name).toBe("NotCollaboratorError");

      const awarenessErr = await expectRejection(stub.getAwarenessState("intruder"));
      expect(awarenessErr.name).toBe("NotCollaboratorError");
    });

    it("the alarm sweep marks a stale agent disconnected within the 10s bound, in one invocation", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");

      // Registers presence and schedules the disconnect-sweep alarm.
      await stub.heartbeat("agent-a");

      let awareness = await stub.getAwarenessState("agent-a");
      expect(awareness[0]).toMatchObject({ agentId: "agent-a", status: "connected" });

      // Simulate the heartbeat having stopped just over 10s ago, without a
      // real 10s wait: reach directly into the DO's own storage (via the
      // Workers-pool test harness's `runInDurableObject`) and backdate
      // `lastSeenAt`.
      await runInDurableObject(stub, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          presence: Record<string, { lastSeenAt: number }>;
        };
        stored.presence["agent-a"]!.lastSeenAt = Date.now() - 10_001;
        await state.storage.put(STORAGE_KEY, stored);
      });

      // The running instance's in-memory state was hydrated before the
      // patch above and won't see it -- evict the instance so the next
      // call reconstructs it from (now-patched) durable storage. The
      // pending alarm itself is storage-backed and survives eviction.
      await evictDurableObject(stub);

      // Force the pending alarm to run immediately, in a single invocation.
      const alarmRan = await runDurableObjectAlarm(stub);
      expect(alarmRan).toBe(true);

      awareness = await stub.getAwarenessState("agent-a");
      expect(awareness).toHaveLength(1);
      expect(awareness[0]).toMatchObject({ agentId: "agent-a", status: "disconnected" });
    });
  });
});
