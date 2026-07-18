import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { SectionDurableObject } from "../../src/durable-objects/section-do.ts";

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
    const v0 = await stub.readMarkdown();
    const staleBase = v0.baseVersion;

    await stub.updateMarkdown("Line one.", v0.baseVersion);
    const v1 = await stub.readMarkdown();
    await stub.updateMarkdown("Line one.\n\nLine two.", v1.baseVersion);
    const v2 = await stub.readMarkdown();
    await stub.updateMarkdown("Line one.\n\nLine two.\n\nLine three.", v2.baseVersion);

    // An agent that read the section at v0 (several updates ago -- simulating
    // 5 minutes offline) submits an edit based on the empty doc.
    const merged = await stub.updateMarkdown("A late arriving line.", staleBase);

    // The late edit's content and everything written since must both survive.
    expect(merged.markdown).toContain("A late arriving line.");
    expect(merged.markdown).toContain("Line one.");
    expect(merged.markdown).toContain("Line two.");
    expect(merged.markdown).toContain("Line three.");

    // Persistence path preserves this, not just the in-memory engine.
    await evictDurableObject(stub);
    const read = await stub.readMarkdown();
    expect(read.markdown).toBe(merged.markdown);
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
});
