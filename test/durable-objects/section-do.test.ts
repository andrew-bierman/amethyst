import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ChangeNotification } from "../../src/durable-objects/section-do.ts";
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
});
