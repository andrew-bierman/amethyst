import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  DISCONNECT_THRESHOLD_MS,
  PRESENCE_SWEEP_INTERVAL_MS,
  STORAGE_KEY,
} from "../../src/durable-objects/document-coordinator-do.ts";
import { expectRejection } from "../support/expect-rejection.ts";

let counter = 0;

/** A fresh document id per test, so tests never share persisted DO storage. */
function freshDoc() {
  counter += 1;
  return env.DOCUMENT_COORDINATOR_DO.getByName(`test-doc-${counter}`);
}

function closed(socket: WebSocket): Promise<CloseEvent> {
  return new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }));
}

async function connectRealtime(
  stub: ReturnType<typeof freshDoc>,
  principalId: string,
  afterCursor = 0,
): Promise<WebSocket> {
  const response = await stub.fetch(
    new Request(`https://coordinator/events?afterCursor=${afterCursor}`, {
      headers: { upgrade: "websocket", "x-amethyst-principal-id": principalId },
    }),
  );
  const socket = response.webSocket;
  if (!socket) throw new Error("expected a WebSocket upgrade response");
  socket.accept();
  return socket;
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

    it("restarts the disconnect-sweep alarm after the roster fully lapses and a new heartbeat arrives", async () => {
      const stub = freshDoc();
      await stub.addCollaborator("agent-a", "agent-a");
      await stub.heartbeat("agent-a");

      // First lapse: backdate presence, evict, and fire the sweep so the roster
      // empties and the alarm stops rescheduling.
      await runInDurableObject(stub, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          presence: Record<string, { lastSeenAt: number }>;
        };
        stored.presence["agent-a"]!.lastSeenAt = Date.now() - DISCONNECT_THRESHOLD_MS - 1;
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(stub);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect((await stub.getAwarenessState("agent-a"))[0]).toMatchObject({
        agentId: "agent-a",
        status: "disconnected",
      });

      // Alarm must genuinely lapse once no agent remains connected.
      expect(await runDurableObjectAlarm(stub)).toBe(false);
      expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();

      // Without evicting the live instance, a fresh heartbeat must observe the
      // cleared `#alarmScheduled` flag and schedule a new sweep alarm.
      await stub.heartbeat("agent-a");
      expect((await stub.getAwarenessState("agent-a"))[0]).toMatchObject({
        agentId: "agent-a",
        status: "connected",
      });
      expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).not.toBeNull();

      // Second sweep after the restart must fire and mark the agent disconnected again.
      await runInDurableObject(stub, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          presence: Record<string, { lastSeenAt: number }>;
        };
        stored.presence["agent-a"]!.lastSeenAt = Date.now() - DISCONNECT_THRESHOLD_MS - 1;
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(stub);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect((await stub.getAwarenessState("agent-a"))[0]).toMatchObject({
        agentId: "agent-a",
        status: "disconnected",
      });
      expect(await runDurableObjectAlarm(stub)).toBe(false);
    });

    it("auto-releases claims held by disconnected agents on disconnect sweep while preserving active agents' claims", async () => {
      const stub = freshDoc();
      await stub.initializeDocument("Claims Sweep", "agent-a");
      await stub.addCollaborator("agent-b", "agent-a", "editor");
      const s1 = await stub.createSection("Section One", undefined, "agent-a");
      const s2 = await stub.createSection("Section Two", undefined, "agent-a");

      await stub.claimSection(s1.sectionId, "agent-a");
      await stub.claimSection(s2.sectionId, "agent-b");
      expect(await stub.readClaims("agent-a")).toHaveLength(2);

      // Backdate only agent-a past the disconnect threshold; agent-b remains fresh.
      await runInDurableObject(stub, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          presence: Record<string, { lastSeenAt: number }>;
        };
        stored.presence["agent-a"]!.lastSeenAt = Date.now() - DISCONNECT_THRESHOLD_MS - 1;
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(stub);

      expect(await runDurableObjectAlarm(stub)).toBe(true);

      const awareness = await stub.getAwarenessState("agent-b");
      expect(awareness).toContainEqual(
        expect.objectContaining({ agentId: "agent-a", status: "disconnected" }),
      );
      expect(awareness).toContainEqual(expect.objectContaining({ agentId: "agent-b", status: "connected" }));

      const remainingClaims = await stub.readClaims("agent-b");
      expect(remainingClaims).toHaveLength(1);
      expect(remainingClaims[0]).toMatchObject({ sectionId: s2.sectionId, agentId: "agent-b" });

      const batch = await stub.readDocumentEvents(0, "agent-b");
      expect(batch.status).toBe("events");
      if (batch.status === "events") {
        expect(batch.events).toContainEqual(
          expect.objectContaining({ type: "presence", operation: "disconnected", actorId: "agent-a" }),
        );
        expect(batch.events).toContainEqual(
          expect.objectContaining({
            type: "claim",
            operation: "claim_released",
            actorId: "agent-a",
            sectionId: s1.sectionId,
          }),
        );
      }

      // Alarm stays scheduled while agent-b remains connected.
      expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).not.toBeNull();
    });

    it("coordinates realtime WebSocket TTL expiry and presence sweeps without clobbering either alarm", async () => {
      const stub = freshDoc();
      await stub.initializeDocument("Coexistence", "owner");
      await stub.addCollaborator("editor", "owner", "editor");

      vi.useFakeTimers({ toFake: ["Date"] });
      let socket: WebSocket | undefined;
      try {
        const t0 = Date.now();
        socket = await connectRealtime(stub, "editor", 0);

        // WebSocket upgrade schedules an alarm and must synchronize `#alarmScheduled`.
        const alarmAfterConnect = await runInDurableObject(stub, (_instance, state) =>
          state.storage.getAlarm(),
        );
        expect(alarmAfterConnect).toBe(t0 + PRESENCE_SWEEP_INTERVAL_MS);

        // A later heartbeat must NOT push out the earlier alarm set by `fetch()`.
        vi.setSystemTime(t0 + 2_000);
        await stub.heartbeat("owner");
        const alarmAfterHeartbeat = await runInDurableObject(stub, (_instance, state) =>
          state.storage.getAlarm(),
        );
        expect(alarmAfterHeartbeat).toBe(alarmAfterConnect);

        // When a WebSocket expires sooner than the next presence sweep, `alarm()`
        // must reschedule for the earliest socket `expiresAt`.
        const shortExpiry = t0 + 3_500;
        await runInDurableObject(stub, async (instance) => {
          const context = (instance as unknown as { ctx: DurableObjectState }).ctx;
          for (const server of context.getWebSockets()) {
            const attachment = server.deserializeAttachment() as { expiresAt: number };
            attachment.expiresAt = shortExpiry;
            server.serializeAttachment(attachment);
          }
        });
        expect(await runDurableObjectAlarm(stub)).toBe(true);
        const alarmForShortExpiry = await runInDurableObject(stub, (_instance, state) =>
          state.storage.getAlarm(),
        );
        expect(alarmForShortExpiry).toBe(shortExpiry);

        // Once the socket expires, it closes with 4001 while the connected
        // presence keeps the presence-sweep alarm active.
        vi.setSystemTime(shortExpiry + 1);
        const socketClosed = closed(socket);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
        expect((await socketClosed).code).toBe(4001);
        expect((await stub.getAwarenessState("owner"))[0]).toMatchObject({
          agentId: "owner",
          status: "connected",
        });
        expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(
          shortExpiry + 1 + PRESENCE_SWEEP_INTERVAL_MS,
        );

        // Once presence also lapses with no remaining sockets, the alarm lapses cleanly.
        vi.setSystemTime(t0 + 2_000 + DISCONNECT_THRESHOLD_MS + 1);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
        expect((await stub.getAwarenessState("owner"))[0]).toMatchObject({
          agentId: "owner",
          status: "disconnected",
        });
        expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
        expect(await runDurableObjectAlarm(stub)).toBe(false);
      } finally {
        vi.useRealTimers();
        if (socket) {
          try {
            socket.close();
          } catch {
            // Already closed during the expiry assertion.
          }
        }
      }
    });
  });

  describe("roles, ownership, and revocation (P3)", () => {
    it("removeCollaborator immediately closes all active WebSockets for the removed principal with 4003 and leaks no post-revocation frames", async () => {
      const stub = freshDoc();
      await stub.initializeDocument("Revocation", "owner");
      await stub.addCollaborator("editor", "owner", "editor");
      const section = await stub.createSection("Sensitive", undefined, "owner");
      await stub.claimSection(section.sectionId, "editor");

      const baseline = await stub.readDocumentEvents(0, "owner");
      if (baseline.status !== "events") throw new Error("expected event batch");

      const editorSocketA = await connectRealtime(stub, "editor", baseline.nextCursor);
      const editorSocketB = await connectRealtime(stub, "editor", baseline.nextCursor);
      const ownerSocket = await connectRealtime(stub, "owner", baseline.nextCursor);

      const editorFramesA: Array<Record<string, unknown>> = [];
      const editorFramesB: Array<Record<string, unknown>> = [];
      const ownerFrames: Array<Record<string, unknown>> = [];
      editorSocketA.addEventListener("message", (event) => {
        editorFramesA.push(JSON.parse(String(event.data)) as Record<string, unknown>);
      });
      editorSocketB.addEventListener("message", (event) => {
        editorFramesB.push(JSON.parse(String(event.data)) as Record<string, unknown>);
      });
      const ownerSawTwoEvents = new Promise<void>((resolve) => {
        ownerSocket.addEventListener("message", (event) => {
          ownerFrames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
          if (ownerFrames.length >= 2) resolve();
        });
      });

      const closedA = closed(editorSocketA);
      const closedB = closed(editorSocketB);

      try {
        await stub.removeCollaborator("editor", "owner");

        expect((await closedA).code).toBe(4003);
        expect((await closedB).code).toBe(4003);
        await ownerSawTwoEvents;

        // Neither revoked socket may receive claim_released or collaborator_removed event frames.
        const expectedCloseFrame = {
          type: "close",
          reason: "access_revoked",
          action: "reauthenticate",
        };
        expect(editorFramesA).toEqual([expectedCloseFrame]);
        expect(editorFramesB).toEqual([expectedCloseFrame]);

        // Remaining collaborators still observe the claim release and membership removal.
        expect(ownerFrames).toContainEqual(
          expect.objectContaining({
            type: "event",
            event: expect.objectContaining({
              type: "claim",
              operation: "claim_released",
              sectionId: section.sectionId,
            }),
          }),
        );
        expect(ownerFrames).toContainEqual(
          expect.objectContaining({
            type: "event",
            event: expect.objectContaining({
              type: "membership",
              operation: "collaborator_removed",
              principalId: "editor",
            }),
          }),
        );

        expect(await stub.readClaims("owner")).toEqual([]);
        await stub.createSection("After Revocation", undefined, "owner");
        expect(editorFramesA).toEqual([expectedCloseFrame]);
        expect(editorFramesB).toEqual([expectedCloseFrame]);
      } finally {
        ownerSocket.close();
        for (const ws of [editorSocketA, editorSocketB]) {
          try {
            ws.close();
          } catch {
            // Already closed by revocation.
          }
        }
      }
    });

    it("enforces bootstrap guards, role transitions, last-owner protection, and preserves viewer roles across ownership transfer", async () => {
      const stub = freshDoc();

      // Bootstrap: setTitle is permitted before the first collaborator exists.
      await stub.setTitle("Bootstrapped", "agent-a");
      await stub.addCollaborator("agent-a", "agent-a");
      await stub.addCollaborator("agent-b", "agent-a", "editor");
      await stub.addCollaborator("agent-c", "agent-a", "viewer");

      // Post-bootstrap guards on setTitle.
      expect((await expectRejection(stub.setTitle("Hack", "intruder"))).name).toBe("NotCollaboratorError");
      expect((await expectRejection(stub.setTitle("Viewer Edit", "agent-c"))).name).toBe(
        "InsufficientCapabilityError",
      );
      await stub.setTitle("Editor Updated", "agent-b");
      expect((await stub.getMetadata("agent-a")).title).toBe("Editor Updated");

      // Role assignment restrictions and transitions.
      expect((await expectRejection(stub.addCollaborator("agent-d", "agent-a", "owner"))).name).toBe(
        "InvalidRoleAssignmentError",
      );
      expect((await expectRejection(stub.addCollaborator("agent-d", "agent-b", "editor"))).name).toBe(
        "InsufficientCapabilityError",
      );

      await stub.addCollaborator("agent-b", "agent-a", "viewer");
      expect(await stub.getRole("agent-b")).toBe("viewer");
      await stub.addCollaborator("agent-b", "agent-a", "editor");
      expect(await stub.getRole("agent-b")).toBe("editor");

      // Last-owner protection.
      expect((await expectRejection(stub.removeCollaborator("agent-a", "agent-a"))).name).toBe(
        "LastOwnerError",
      );

      // Ownership transfer demotes the former owner to editor without escalating viewers.
      await stub.transferOwnership("agent-b", "agent-a");
      expect(await stub.getRole("agent-b")).toBe("owner");
      expect(await stub.getRole("agent-a")).toBe("editor");
      expect(await stub.getRole("agent-c")).toBe("viewer");

      // New owner can remove the former owner, but still cannot remove itself as last owner.
      await stub.removeCollaborator("agent-a", "agent-b");
      expect((await stub.getMetadata("agent-b")).collaborators).toEqual(["agent-b", "agent-c"]);
      expect((await expectRejection(stub.removeCollaborator("agent-b", "agent-b"))).name).toBe(
        "LastOwnerError",
      );
    });
  });
});
