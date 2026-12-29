import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  type ChangeNotification,
  COMPACTION_DUE_KEY,
  CONTENT_OUTBOX_KEY,
  CONTENT_SEQUENCE_KEY,
  PENDING_CHECKPOINT_KEY,
  RETENTION_FLOOR_KEY,
  RETENTION_WINDOW_MS,
  STORAGE_KEY,
} from "../../src/durable-objects/section-do.ts";
import { sectionDoName } from "../../src/durable-objects/section-routing.ts";
import { expectRejection } from "../support/expect-rejection.ts";

let counter = 0;

/** A fresh section id per test, so tests never share persisted DO storage. */
function freshStub() {
  counter += 1;
  return env.SECTION_DO.getByName(`test-section-${counter}`);
}

describe("SectionDurableObject", () => {
  it("readMarkdown on a freshly created section returns an empty string, not an error", async () => {
    const stub = freshStub();
    const { markdown, baseVersion } = await stub.readMarkdown();
    expect(markdown).toBe("");
    expect(typeof baseVersion).toBe("string");
    expect(baseVersion.length).toBeGreaterThan(0);
  });

  it("updateMarkdown then readMarkdown returns the new content and an updated baseVersion", async () => {
    const stub = freshStub();
    const initial = await stub.readMarkdown();

    const updated = await stub.updateMarkdown("Hello, world.", initial.baseVersion);
    expect(updated.markdown).toBe("Hello, world.");
    expect(updated.baseVersion).not.toBe(initial.baseVersion);

    const read = await stub.readMarkdown();
    expect(read.markdown).toBe("Hello, world.");
    expect(read.baseVersion).toBe(updated.baseVersion);
  });

  it("accepts exactly MAX_SECTION_BYTES measured as UTF-8", async () => {
    const stub = freshStub();
    const initial = await stub.readMarkdown();
    const limit = Number(env.MAX_SECTION_BYTES);
    const markdown = `${"a".repeat(limit - 4)}💎`;
    expect(new TextEncoder().encode(markdown)).toHaveLength(limit);

    const result = await stub.updateMarkdown(markdown, initial.baseVersion);
    expect(result.status).toBe("applied");
    expect(new TextEncoder().encode(result.markdown)).toHaveLength(limit);
  });

  it("rejects content over MAX_SECTION_BYTES before mutation", async () => {
    const stub = freshStub();
    const initial = await stub.readMarkdown();
    const markdown = "a".repeat(Number(env.MAX_SECTION_BYTES) + 1);

    const error = await expectRejection(stub.updateMarkdown(markdown, initial.baseVersion));
    expect(error.name).toBe("SectionSizeLimitError");
    expect((error as Error & { code?: string }).code).toBe("section_size_limit_exceeded");
    expect(error.message).toContain(env.MAX_SECTION_BYTES);
    expect(await stub.readMarkdown()).toEqual(initial);
  });

  it("content persists across a simulated hibernation/rehydration cycle", async () => {
    const stub = freshStub();
    const initial = await stub.readMarkdown();
    await stub.updateMarkdown("Persisted content.", initial.baseVersion);

    // Simulate eviction (cold start / hibernation wake): tears down the
    // in-memory DO instance while preserving durable storage. The next call
    // through the same stub re-runs the constructor, exercising the
    // blockConcurrencyWhile hydration path against real persisted storage.
    await evictDurableObject(stub);

    const read = await stub.readMarkdown();
    expect(read.markdown).toBe("Persisted content.");
  });

  it("two updateMarkdown calls anchored to the same baseVersion both land through the persisted storage path with no data loss", async () => {
    const stub = freshStub();
    const initial = await stub.readMarkdown();
    await stub.updateMarkdown("# Title\n\nFirst paragraph.\n\nSecond paragraph.", initial.baseVersion);
    const base = await stub.readMarkdown();

    // Two agents, both anchored to `base.baseVersion`, editing disjoint paragraphs.
    const afterFirst = await stub.updateMarkdown(
      "# Title\n\nFirst paragraph EDITED.\n\nSecond paragraph.",
      base.baseVersion,
    );
    const afterSecond = await stub.updateMarkdown(
      "# Title\n\nFirst paragraph.\n\nSecond paragraph EDITED.",
      base.baseVersion,
    );

    expect(afterFirst.markdown).toContain("First paragraph EDITED.");
    // The second write is anchored to the same base as the first, so it must
    // not clobber the first agent's already-persisted change.
    expect(afterSecond.markdown).toContain("First paragraph EDITED.");
    expect(afterSecond.markdown).toContain("Second paragraph EDITED.");

    // Persisted storage reflects both changes, not just the in-memory engine.
    await evictDurableObject(stub);
    const read = await stub.readMarkdown();
    expect(read.markdown).toContain("First paragraph EDITED.");
    expect(read.markdown).toContain("Second paragraph EDITED.");
  });

  it("an updateMarkdown call anchored to a baseVersion several updates behind current still merges correctly", async () => {
    const stub = freshStub();
    const empty = await stub.readMarkdown();
    const seeded = await stub.updateMarkdown("Line one.\n\nLine two.\n\nLine three.", empty.baseVersion);
    const staleBase = seeded.baseVersion;

    await stub.updateMarkdown("Line one UPDATED.\n\nLine two.\n\nLine three.", seeded.baseVersion);
    const v2 = await stub.readMarkdown();
    await stub.updateMarkdown("Line one UPDATED.\n\nLine two UPDATED.\n\nLine three.", v2.baseVersion);

    // An agent that read the section at v0 (several updates ago -- simulating
    // 5 minutes offline) submits a disjoint append based on that older doc.
    const merged = await stub.updateMarkdown(
      "Line one.\n\nLine two.\n\nLine three.\n\nA late arriving line.",
      staleBase,
    );

    // The late edit's content and everything written since must both survive.
    expect(merged.markdown).toContain("A late arriving line.");
    expect(merged.markdown).toContain("Line one UPDATED.");
    expect(merged.markdown).toContain("Line two UPDATED.");
    expect(merged.markdown).toContain("Line three.");

    // Persistence path preserves this, not just the in-memory engine.
    await evictDurableObject(stub);
    const read = await stub.readMarkdown();
    expect(read.markdown).toBe(merged.markdown);
  });

  it("returns a transport-safe typed conflict without persisting or broadcasting a partial edit", async () => {
    const stub = freshStub();
    const initial = await stub.readMarkdown();
    const seeded = await stub.updateMarkdown("The estimate is three days.", initial.baseVersion);
    const ws = await (async () => {
      const response = await stub.fetch("https://section-do/subscribe", {
        headers: { Upgrade: "websocket" },
      });
      const socket = response.webSocket!;
      socket.accept();
      return socket;
    })();

    const firstNotification = new Promise<ChangeNotification>((resolve) => {
      ws.addEventListener(
        "message",
        (event: MessageEvent) => {
          resolve(JSON.parse(event.data as string) as ChangeNotification);
        },
        { once: true },
      );
    });
    const first = await stub.updateMarkdown("The estimate is five days.", seeded.baseVersion);
    expect((await firstNotification).baseVersion).toBe(first.baseVersion);

    let conflictBroadcast = false;
    ws.addEventListener(
      "message",
      () => {
        conflictBroadcast = true;
      },
      { once: true },
    );
    const conflict = await stub.updateMarkdown("The estimate is eight days.", seeded.baseVersion);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(conflict.status).toBe("conflict");
    if (conflict.status !== "conflict") throw new Error("expected an explicit conflict result");
    expect(conflict.code).toBe("overlapping_changes");
    expect(conflict.recovery).toBe("re_read_and_retry");
    expect(conflict.markdown).toBe(first.markdown);
    expect(conflict.baseVersion).toBe(first.baseVersion);
    expect(conflictBroadcast).toBe(false);
    expect(await stub.readMarkdown()).toEqual({
      markdown: first.markdown,
      baseVersion: first.baseVersion,
    });

    ws.close();
  });

  describe("diffSince", () => {
    it("returns the changes since a stale state vector", async () => {
      const stub = freshStub();
      const initial = await stub.readMarkdown();
      await stub.updateMarkdown("New content added.", initial.baseVersion);

      const diff = await stub.diffSince(initial.baseVersion);
      expect(diff).toContain("+ New content added.");
    });

    it("returns an empty-ish diff (no +/- lines) for the current state vector", async () => {
      const stub = freshStub();
      const initial = await stub.readMarkdown();
      const updated = await stub.updateMarkdown("Some content.", initial.baseVersion);

      const diff = await stub.diffSince(updated.baseVersion);
      expect(diff.split("\n").every((line) => line.startsWith("  "))).toBe(true);
    });
  });

  describe("WebSocket change broadcast (U6)", () => {
    /** Opens and accepts a client-side WebSocket to `stub`'s one-way change-notification channel. */
    async function openSubscription(stub: ReturnType<typeof freshStub>): Promise<WebSocket> {
      const response = await stub.fetch("https://section-do/subscribe", {
        headers: { Upgrade: "websocket" },
      });
      const ws = response.webSocket;
      if (!ws) throw new Error("expected a WebSocket upgrade response");
      ws.accept();
      return ws;
    }

    /** Resolves with the next parsed message received on `ws`. */
    function nextMessage(ws: WebSocket): Promise<ChangeNotification> {
      return new Promise((resolve) => {
        ws.addEventListener(
          "message",
          (event: MessageEvent) => {
            const raw =
              typeof event.data === "string"
                ? event.data
                : new TextDecoder().decode(event.data as ArrayBuffer);
            resolve(JSON.parse(raw) as ChangeNotification);
          },
          { once: true },
        );
      });
    }

    it("rejects a fetch() request that doesn't carry an Upgrade: websocket header", async () => {
      const stub = freshStub();
      const response = await stub.fetch("https://section-do/subscribe");
      expect(response.status).toBe(426);
    });

    it("broadcasts a change notification with the new baseVersion and the correct diff after updateMarkdown", async () => {
      const stub = freshStub();
      const initial = await stub.readMarkdown();
      const ws = await openSubscription(stub);

      const pending = nextMessage(ws);
      const updated = await stub.updateMarkdown("New content added.", initial.baseVersion);

      const notification = await pending;
      expect(notification.baseVersion).toBe(updated.baseVersion);
      expect(notification.diff).toContain("+ New content added.");

      ws.close();
    });

    it("delivers the same notification to two concurrent subscribers", async () => {
      const stub = freshStub();
      const initial = await stub.readMarkdown();
      const wsA = await openSubscription(stub);
      const wsB = await openSubscription(stub);

      const pendingA = nextMessage(wsA);
      const pendingB = nextMessage(wsB);
      await stub.updateMarkdown("Shared update.", initial.baseVersion);

      const [notificationA, notificationB] = await Promise.all([pendingA, pendingB]);
      expect(notificationA).toEqual(notificationB);
      expect(notificationA.diff).toContain("+ Shared update.");

      wsA.close();
      wsB.close();
    });
  });

  describe("eviction resilience, compaction, and outbox recovery", () => {
    it("recovers content and retention floor after eviction, rejecting stale baseVersions while accepting current edits", async () => {
      const stub = freshStub();
      const v0 = await stub.readMarkdown();
      const v1 = await stub.updateMarkdown("First draft.", v0.baseVersion);
      const v2 = await stub.updateMarkdown("First draft.\n\nSecond paragraph.", v1.baseVersion);

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
        vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
      } finally {
        vi.useRealTimers();
      }

      const persistedFloor = await runInDurableObject(stub, (_instance, state) =>
        state.storage.get<Uint8Array>(RETENTION_FLOOR_KEY),
      );
      expect(persistedFloor).toBeInstanceOf(Uint8Array);
      expect(persistedFloor!.byteLength).toBeGreaterThan(0);

      await evictDurableObject(stub);

      const afterEviction = await stub.readMarkdown();
      expect(afterEviction.markdown).toBe(v2.markdown);

      for (const staleBase of [v0.baseVersion, v1.baseVersion]) {
        const updateError = await expectRejection(stub.updateMarkdown("Stale edit.", staleBase));
        expect(updateError.name).toBe("BaseVersionTooStaleError");

        const diffError = await expectRejection(stub.diffSince(staleBase));
        expect(diffError.name).toBe("BaseVersionTooStaleError");
      }

      // The baseVersion at the retention floor remains valid for reads/writes.
      const diffAtFloor = await stub.diffSince(v2.baseVersion);
      expect(diffAtFloor.split("\n").every((line) => line.startsWith("  "))).toBe(true);

      const v3 = await stub.updateMarkdown(
        "First draft.\n\nSecond paragraph.\n\nPost-eviction addition.",
        v2.baseVersion,
      );
      expect(v3.status).toBe("applied");
      expect(v3.markdown).toContain("Post-eviction addition.");

      await evictDurableObject(stub);
      expect((await stub.readMarkdown()).markdown).toBe(v3.markdown);
    });

    it("skips redundant compaction writes on idle ticks and restores the compaction alarm from COMPACTION_DUE_KEY across eviction", async () => {
      const stub = freshStub();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const v0 = await stub.readMarkdown();
        await stub.updateMarkdown("Stable content.", v0.baseVersion);

        // Tick 1 stages the pending checkpoint; Tick 2 promotes it into the
        // retention floor and clears the pending checkpoint.
        vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
        vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
        expect(await runDurableObjectAlarm(stub)).toBe(true);

        const afterPromotion = await runInDurableObject(stub, async (_instance, state) => ({
          pending: await state.storage.get<Uint8Array>(PENDING_CHECKPOINT_KEY),
          dueAt: await state.storage.get<number>(COMPACTION_DUE_KEY),
          alarm: await state.storage.getAlarm(),
        }));
        expect(afterPromotion.pending).toBeUndefined();
        expect(afterPromotion.dueAt).toBeDefined();
        expect(afterPromotion.alarm).toBe(afterPromotion.dueAt);

        // Simulate a missing alarm across eviction: hydration must restore the
        // persisted COMPACTION_DUE_KEY deadline rather than delaying another full window.
        await runInDurableObject(stub, async (_instance, state) => {
          await state.storage.deleteAlarm();
        });
        await evictDurableObject(stub);
        await stub.readMarkdown();

        const restoredAlarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
        expect(restoredAlarm).toBe(afterPromotion.dueAt);

        // Tick 3 with no edits since the active floor must only advance COMPACTION_DUE_KEY
        // and skip redundant STORAGE_KEY / RETENTION_FLOOR_KEY / PENDING_CHECKPOINT_KEY writes.
        vi.setSystemTime(afterPromotion.dueAt!);
        await runInDurableObject(stub, async (instance, state) => {
          const putSpy = vi.spyOn(state.storage, "put");
          try {
            await instance.alarm();
            expect(putSpy).toHaveBeenCalledTimes(1);
            const written = putSpy.mock.calls[0]?.[0];
            expect(written).toEqual({
              [COMPACTION_DUE_KEY]: afterPromotion.dueAt! + RETENTION_WINDOW_MS,
            });
            expect(written).not.toHaveProperty(STORAGE_KEY);
            expect(written).not.toHaveProperty(RETENTION_FLOOR_KEY);
            expect(written).not.toHaveProperty(PENDING_CHECKPOINT_KEY);
          } finally {
            putSpy.mockRestore();
          }
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("drains a persisted content outbox across eviction and restores the compaction alarm afterward", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const docId = `section-outbox-${crypto.randomUUID()}`;
        const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
        await coordinator.initializeDocument("Outbox Recovery", "owner");
        const section = await coordinator.createSection("Body", undefined, "owner");
        const sectionStub = env.SECTION_DO.getByName(sectionDoName(docId, section.sectionId));
        const snapshot = await sectionStub.readMarkdown();

        const compactionDueAt = await runInDurableObject(sectionStub, (_instance, state) =>
          state.storage.get<number>(COMPACTION_DUE_KEY),
        );
        expect(compactionDueAt).toBeDefined();

        const retryAt = Date.now() + 1_000;
        await runInDurableObject(sectionStub, async (_instance, state) => {
          await state.storage.put(CONTENT_OUTBOX_KEY, [
            {
              sequence: 1,
              docId,
              sectionId: section.sectionId,
              actorId: "owner",
              baseVersion: snapshot.baseVersion,
              createdAt: Date.now(),
              attempts: 1,
              nextAttemptAt: retryAt,
            },
          ]);
          await state.storage.put(CONTENT_SEQUENCE_KEY, 1);
        });

        await evictDurableObject(sectionStub);
        await sectionStub.readMarkdown();

        // Hydration pulls the alarm earlier to the pending outbox retry deadline.
        const alarmBeforeDrain = await runInDurableObject(sectionStub, (_instance, state) =>
          state.storage.getAlarm(),
        );
        expect(alarmBeforeDrain).toBe(retryAt);

        vi.setSystemTime(retryAt + 1);
        expect(await runDurableObjectAlarm(sectionStub)).toBe(true);

        const afterDrain = await runInDurableObject(sectionStub, async (_instance, state) => ({
          outbox: await state.storage.get<unknown[]>(CONTENT_OUTBOX_KEY),
          alarm: await state.storage.getAlarm(),
        }));
        expect(afterDrain.outbox).toEqual([]);
        expect(afterDrain.alarm).toBe(compactionDueAt);

        const batch = await coordinator.readDocumentEvents(0, "owner");
        expect(batch.status).toBe("events");
        if (batch.status === "events") {
          expect(batch.events).toContainEqual(
            expect.objectContaining({
              type: "content",
              operation: "section_updated",
              sectionId: section.sectionId,
              actorId: "owner",
              baseVersion: snapshot.baseVersion,
            }),
          );
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
