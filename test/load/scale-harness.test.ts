/**
 * U8 load harness: persistence hardening & scale/offline validation.
 *
 * Exercises the DO/coordinator layers built in U3-U7 (in-process DO stubs
 * via `@cloudflare/vitest-pool-workers`, not a live network) at volumes
 * meant to give real evidence for the plan's Success Criteria #1, #3, #4,
 * plus KTD6's compaction/retention design -- not just pass/fail assertions.
 * Per the plan's Execution note, measured latency numbers are logged via
 * `console.info` so they're visible in the test run's output for review
 * against the scale target, rather than only asserted against a threshold.
 *
 * Scale numbers used (see each `describe` block for the specific rationale):
 *  - Cross-section and hot-section scenarios both use the plan's literal
 *    R14 numbers -- 50 simulated agents, 100 sections per document -- since
 *    each operation here is cheap (short markdown, no CRDT reconstruction
 *    over "days to weeks" of history) and the full 50/100 scale completes
 *    in low single-digit seconds under this harness, so there was no need
 *    to scale down.
 *  - The compaction and structural-coherence scenarios use smaller counts
 *    (tens, not hundreds, of operations) because they're validating a
 *    PROPERTY (storage shrinks; results stay schema-valid) rather than the
 *    scale target itself, and don't need R14's full volume to do so.
 */

import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { parseMarkdown } from "../../src/crdt/markdown-schema.ts";
import {
  RETENTION_FLOOR_KEY,
  RETENTION_WINDOW_MS,
  STORAGE_KEY,
} from "../../src/durable-objects/section-do.ts";
import { expectRejection } from "../support/expect-rejection.ts";

let sectionCounter = 0;
let docCounter = 0;

/** A fresh section id per test/scenario, so tests never share persisted DO storage. */
function freshSectionStub() {
  sectionCounter += 1;
  return env.SECTION_DO.getByName(`load-section-${sectionCounter}`);
}

/** A fresh document (coordinator) id per test/scenario. */
function freshDocStub() {
  docCounter += 1;
  return env.DOCUMENT_COORDINATOR_DO.getByName(`load-doc-${docCounter}`);
}

/** Wall-clock latency of one `await`-ed operation, in milliseconds. */
async function timed<T>(op: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await op();
  const ms = performance.now() - start;
  return { result, ms };
}

/** p50/p95/max summary of a batch of latency measurements, for logging. */
function summarize(label: string, latenciesMs: number[]): void {
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const p = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  const total = sorted.reduce((sum, v) => sum + v, 0);
  console.info(
    `[scale-harness] ${label}: n=${sorted.length} p50=${p(0.5).toFixed(1)}ms p95=${p(0.95).toFixed(1)}ms ` +
      `max=${sorted[sorted.length - 1]!.toFixed(1)}ms mean=${(total / sorted.length).toFixed(1)}ms`,
  );
}

/** Sets up a document with `agentCount` collaborators and `sectionCount` empty sections. */
async function setupDocument(
  agentCount: number,
  sectionCount: number,
): Promise<{ stub: ReturnType<typeof freshDocStub>; agentIds: string[]; sectionIds: string[] }> {
  const stub = freshDocStub();
  const agentIds = Array.from({ length: agentCount }, (_, i) => `agent-${i}`);
  const sectionIds: string[] = [];

  await stub.addCollaborator(agentIds[0]!, agentIds[0]!);
  for (const agentId of agentIds.slice(1)) {
    await stub.addCollaborator(agentId, agentIds[0]!);
  }
  for (let i = 0; i < sectionCount; i++) {
    const entry = await stub.createSection(`Section ${i}`, undefined, agentIds[0]!);
    sectionIds.push(entry.sectionId);
  }

  return { stub, agentIds, sectionIds };
}

describe("scale harness: compaction (KTD6/U8)", () => {
  it("compaction reduces stored data size after many updates while readMarkdown output is unchanged", async () => {
    const stub = freshSectionStub();
    let current = await stub.readMarkdown();

    // 60 sequential churn edits (whole-content replacement, so each one
    // deletes the previous paragraph and inserts a new one) -- enough to
    // accumulate meaningful tombstone history without needing hundreds of
    // round trips just to prove the shrinkage property.
    for (let i = 1; i <= 60; i++) {
      current = await stub.updateMarkdown(
        `Revision ${i} of the paragraph, with some extra padding text.`,
        current.baseVersion,
      );
    }

    const sizeBeforeCompaction = await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get<Uint8Array>(STORAGE_KEY))!;
      return stored.length;
    });

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
    // Tick 1: no pending checkpoint yet (first-ever alarm), so this just
    // captures the initial checkpoint -- nothing is compacted away yet.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
    // Tick 2: promotes that checkpoint and physically compacts everything
    // before it (see `alarm()`'s doc comment in section-do.ts).
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    vi.useRealTimers();

    const sizeAfterCompaction = await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get<Uint8Array>(STORAGE_KEY))!;
      return stored.length;
    });

    console.info(
      `[scale-harness] compaction: ${sizeBeforeCompaction}B -> ${sizeAfterCompaction}B ` +
        `(${(100 * (1 - sizeAfterCompaction / sizeBeforeCompaction)).toFixed(1)}% reduction)`,
    );
    expect(sizeAfterCompaction).toBeLessThan(sizeBeforeCompaction);

    // Content is unchanged -- compaction is a storage optimization, not a
    // content-affecting operation. Verified both from the live instance and
    // after a simulated hibernation cycle (persisted storage, not just the
    // in-memory doc).
    const readAfter = await stub.readMarkdown();
    expect(readAfter.markdown).toBe(current.markdown);

    await evictDurableObject(stub);
    const readAfterEviction = await stub.readMarkdown();
    expect(readAfterEviction.markdown).toBe(current.markdown);
  });

  it("a baseVersion older than the retention floor is rejected with a clear, typed error (not a silent incomplete merge)", async () => {
    const stub = freshSectionStub();
    const v0 = await stub.readMarkdown();
    const staleBase = v0.baseVersion;

    await stub.updateMarkdown("First revision.", v0.baseVersion);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
      // Two compaction ticks: the first captures a checkpoint AFTER v0 (since
      // the write above already landed), the second promotes it, making
      // `staleBase` (captured before that write) fall below the new floor.
      await runDurableObjectAlarm(stub);
      vi.setSystemTime(Date.now() + RETENTION_WINDOW_MS);
      await runDurableObjectAlarm(stub);
    } finally {
      vi.useRealTimers();
    }

    const error = await stub.updateMarkdown("Stale write.", staleBase).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("BaseVersionTooStaleError");

    const diffError = await stub.diffSince(staleBase).catch((e: unknown) => e as Error);
    expect(diffError).toBeInstanceOf(Error);
    expect((diffError as Error).name).toBe("BaseVersionTooStaleError");
  });

  it("compaction retention floor survives hibernation/eviction, still rejecting stale baseVersions while post-eviction edits converge", async () => {
    const stub = freshSectionStub();
    const v0 = await stub.readMarkdown();
    const staleBase = v0.baseVersion;

    const seeded = await stub.updateMarkdown("Alpha baseline.\n\nBeta baseline.", v0.baseVersion);
    const revised = await stub.updateMarkdown("Alpha revised.\n\nBeta baseline.", seeded.baseVersion);
    expect(revised.status).toBe("applied");

    vi.useFakeTimers();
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

    // Evict the SectionDO so the retention floor must be rehydrated from durable storage.
    await evictDurableObject(stub);

    const staleUpdateErr = await expectRejection(
      stub.updateMarkdown("Stale write after eviction.", staleBase),
    );
    expect(staleUpdateErr.name).toBe("BaseVersionTooStaleError");

    const staleDiffErr = await expectRejection(stub.diffSince(staleBase));
    expect(staleDiffErr.name).toBe("BaseVersionTooStaleError");

    // Fresh concurrent disjoint edits anchored to the rehydrated version still converge.
    const afterEviction = await stub.readMarkdown();
    expect(afterEviction.markdown).toBe("Alpha revised.\n\nBeta baseline.");

    const editA = await stub.updateMarkdown(
      "Alpha post-eviction.\n\nBeta baseline.",
      afterEviction.baseVersion,
    );
    const editB = await stub.updateMarkdown(
      "Alpha revised.\n\nBeta post-eviction.",
      afterEviction.baseVersion,
    );
    expect(editA.status).toBe("applied");
    expect(editB.status).toBe("applied");
    expect(editB.markdown).toContain("Alpha post-eviction.");
    expect(editB.markdown).toContain("Beta post-eviction.");

    // Converged post-eviction edits survive another eviction cycle intact.
    await evictDurableObject(stub);
    const finalRead = await stub.readMarkdown();
    expect(finalRead.markdown).toBe(editB.markdown);
  });

  it("compaction running concurrently with an in-flight updateMarkdown does not lose or corrupt the write, regardless of execution order", async () => {
    // Run several rounds: the Durable Objects runtime serializes requests to
    // a single instance one at a time (this class explicitly relies on that
    // guarantee -- see section-do.ts's class doc comment), so racing these
    // two calls from the client side only exercises WHICH ORDER the runtime
    // picks, never a torn/interleaved state. Every round must land cleanly.
    for (let round = 1; round <= 5; round++) {
      const stub = freshSectionStub();
      const initial = await stub.readMarkdown();
      const marker = `Concurrent write marker round ${round}.`;

      const [updateResult] = await Promise.all([
        stub.updateMarkdown(marker, initial.baseVersion),
        runDurableObjectAlarm(stub),
      ]);

      expect(updateResult.markdown).toBe(marker);

      const finalRead = await stub.readMarkdown();
      expect(finalRead.markdown).toBe(marker);

      await evictDurableObject(stub);
      const readAfterEviction = await stub.readMarkdown();
      expect(readAfterEviction.markdown).toBe(marker);
    }
  });
});

describe("scale harness: offline/reconnect merge (Success Criterion #3)", () => {
  it("an agent's locally-buffered edit, anchored to a baseVersion from before other agents' concurrent edits, merges cleanly on reconnect", async () => {
    const { stub, agentIds, sectionIds } = await setupDocument(3, 1);
    const [onlineAgentA, onlineAgentB, offlineAgent] = agentIds;
    const sectionId = sectionIds[0]!;

    const empty = await stub.getSectionContent(sectionId, offlineAgent!);
    const v0 = await stub.updateSectionContent(
      sectionId,
      "Architecture baseline.\n\nLOE baseline.\n\nRisk baseline.",
      empty.baseVersion,
      onlineAgentA!,
    );
    // The offline agent captures this baseVersion and then goes dark --
    // simulating "up to 5 minutes offline" (R4). It keeps generating local
    // edits against `v0` while other agents' writes land on the server.
    const offlineBase = v0.baseVersion;

    await stub.updateSectionContent(
      sectionId,
      "Architecture from online agent A.\n\nLOE baseline.\n\nRisk baseline.",
      v0.baseVersion,
      onlineAgentA!,
    );
    const afterA = await stub.getSectionContent(sectionId, onlineAgentB!);
    await stub.updateSectionContent(
      sectionId,
      "Architecture from online agent A.\n\nLOE from online agent B.\n\nRisk baseline.",
      afterA.baseVersion,
      onlineAgentB!,
    );

    // The offline agent reconnects and submits its buffered edit, still
    // anchored to the original `offlineBase` it read before going dark.
    const merged = await stub.updateSectionContent(
      sectionId,
      "Architecture baseline.\n\nLOE baseline.\n\nRisk added while offline.",
      offlineBase,
      offlineAgent!,
    );

    expect(merged.status).toBe("applied");
    expect(merged.markdown).toContain("Architecture from online agent A.");
    expect(merged.markdown).toContain("LOE from online agent B.");
    expect(merged.markdown).toContain("Risk added while offline.");
  });
});

describe("scale harness: cross-section scale (Success Criterion #4)", () => {
  const AGENT_COUNT = 50;
  const SECTION_COUNT = 100;

  it(`${AGENT_COUNT} agents write across ${SECTION_COUNT} distinct sections concurrently, converging with no cross-section latency degradation`, async () => {
    const { stub, agentIds, sectionIds } = await setupDocument(AGENT_COUNT, SECTION_COUNT);

    // Each of the 100 sections gets exactly one write, from an agent chosen
    // by round-robin over the 50 agents -- so every agent and every section
    // from the plan's R14 numbers participates. Each section's own
    // baseVersion is read up front (a `baseVersion` token is only ever
    // meaningful against the specific section's own Y.Doc it was captured
    // from -- each has its own randomly assigned Yjs client ID -- so one
    // section's token can never be reused for another's), keeping the timed
    // phase below measuring the write path alone, for a fair comparison
    // against the hot-section scenario's measurement.
    const baseVersions = await Promise.all(
      sectionIds.map((sectionId, i) => stub.getSectionContent(sectionId, agentIds[i % AGENT_COUNT]!)),
    );

    const latencies: number[] = [];
    const start = performance.now();
    await Promise.all(
      sectionIds.map(async (sectionId, i) => {
        const agentId = agentIds[i % AGENT_COUNT]!;
        const { ms } = await timed(async () => {
          const result = await stub.updateSectionContent(
            sectionId,
            `Update from ${agentId} on section ${i}.`,
            baseVersions[i]!.baseVersion,
            agentId,
          );
          expect(result.status).toBe("applied");
          return result.markdown;
        });
        latencies.push(ms);
      }),
    );
    const totalMs = performance.now() - start;

    summarize(
      `cross-section (${AGENT_COUNT} agents / ${SECTION_COUNT} sections, 1 write/section)`,
      latencies,
    );
    console.info(`[scale-harness] cross-section total wall time: ${totalMs.toFixed(1)}ms`);

    // Convergence: every section's write actually landed.
    for (let i = 0; i < sectionIds.length; i++) {
      const agentId = agentIds[i % AGENT_COUNT]!;
      const snapshot = await stub.getSectionContent(sectionIds[i]!, agentId);
      expect(snapshot.markdown).toBe(`Update from ${agentId} on section ${i}.`);
    }

    // No individual write should be wildly slower than the pack -- cross-
    // section activity must not degrade an unrelated section's latency
    // (R14). A generous but meaningful bound: no single write over 2s.
    expect(Math.max(...latencies)).toBeLessThan(2000);
  });
});

describe("scale harness: hot-section contention", () => {
  const AGENT_COUNT = 50;
  const WRITES_PER_AGENT = 2; // matches the cross-section scenario's 100 total operations for a fair comparison

  it(`${AGENT_COUNT} agents concentrate ${AGENT_COUNT * WRITES_PER_AGENT} concurrent writes on a SINGLE shared section`, async () => {
    const { stub, agentIds, sectionIds } = await setupDocument(AGENT_COUNT, 1);
    const sectionId = sectionIds[0]!;
    const initial = await stub.getSectionContent(sectionId, agentIds[0]!);

    const latencies: number[] = [];
    const start = performance.now();
    const operations = agentIds.flatMap((agentId) =>
      Array.from({ length: WRITES_PER_AGENT }, (_, round) => ({ agentId, round })),
    );
    const firstAttempts = await Promise.all(
      operations.map(async (operation) => {
        const marker = `${operation.agentId} note ${operation.round}.`;
        const operationStart = performance.now();
        const result = await stub.updateSectionContent(
          sectionId,
          marker,
          initial.baseVersion,
          operation.agentId,
        );
        latencies.push(performance.now() - operationStart);
        return { operation, result };
      }),
    );

    const conflicts = firstAttempts.filter(({ result }) => result.status === "conflict");
    expect(firstAttempts.filter(({ result }) => result.status === "applied")).toHaveLength(1);
    expect(conflicts).toHaveLength(operations.length - 1);

    // A real client would queue conflict recovery rather than stampede the
    // same hot section again. Re-read/retry each rejected intent against the
    // latest snapshot; every retry must now apply without guessing.
    for (const { operation, result } of conflicts) {
      if (result.status !== "conflict") throw new Error("expected conflict result");
      expect(result.code).toBe("overlapping_changes");
      expect(result.recovery).toBe("re_read_and_retry");
      const current = await stub.getSectionContent(sectionId, operation.agentId);
      const marker = `${operation.agentId} note ${operation.round}.`;
      const retry = await stub.updateSectionContent(
        sectionId,
        `${current.markdown}\n\n${marker}`,
        current.baseVersion,
        operation.agentId,
      );
      expect(retry.status).toBe("applied");
    }
    const totalMs = performance.now() - start;

    summarize(
      `hot-section (${AGENT_COUNT} agents x ${WRITES_PER_AGENT} writes, 1 shared section)`,
      latencies,
    );
    console.info(`[scale-harness] hot-section total wall time: ${totalMs.toFixed(1)}ms`);
    console.info(`[scale-harness] hot-section explicit conflicts recovered: ${conflicts.length}`);

    // Convergence: every agent's note survived, despite all being anchored
    // to the same (increasingly stale, as the DO serializes them one at a
    // time) initial baseVersion -- exercising per-write base-snapshot
    // reconstruction against a live doc that's moved on, at real volume.
    const final = await stub.getSectionContent(sectionId, agentIds[0]!);
    for (const { agentId, round } of operations) {
      expect(final.markdown).toContain(`${agentId} note ${round}.`);
    }
    expect(conflicts.length).toBeGreaterThan(0);

    // Generous bound consistent with the cross-section scenario's -- the
    // point of logging both is to let the numbers themselves be reviewed
    // for a latency GAP between hot and cross-section, not to gate on an
    // exact threshold here (see the reported numbers in this unit's summary).
    expect(Math.max(...latencies)).toBeLessThan(5000);
  });
});

describe("scale harness: structural coherence at scale", () => {
  const SECTION_COUNT = 40;

  it(`concurrent edits restructuring nested lists and table cells across ${SECTION_COUNT} sections converge to schema-valid ProseMirror docs`, async () => {
    // Two agents per section, one editing a list item and the other a
    // table cell -- exactly the disjoint-node-type pattern U2's
    // "nested-structure convergence" test (test/crdt/section-doc.test.ts)
    // already proves safe for an isolated pair, scaled here to 40
    // concurrent sections instead of one. Several edits inside the same
    // short list can be classified as overlapping and now correctly produce
    // explicit recovery; this case extends the disjoint-node-type proof.
    const { stub, agentIds, sectionIds } = await setupDocument(2, SECTION_COUNT);
    const [listAgent, tableAgent] = agentIds;

    const baseMarkdown = [
      "* Item one",
      "* Item two",
      "* Item three",
      "",
      "| A | B |",
      "| --- | --- |",
      "| a1 | b1 |",
      "| a2 | b2 |",
    ].join("\n");

    await Promise.all(
      sectionIds.map(async (sectionId) => {
        const v0 = await stub.getSectionContent(sectionId, listAgent!);
        await stub.updateSectionContent(sectionId, baseMarkdown, v0.baseVersion, listAgent!);
        const seeded = await stub.getSectionContent(sectionId, listAgent!);

        const editList = baseMarkdown.replace("Item two", "Item two EDITED");
        const editTable = baseMarkdown.replace("b2", "b2 EDITED");

        await Promise.all(
          [
            [editList, listAgent!],
            [editTable, tableAgent!],
          ].map(async ([markdown, agentId]) => {
            const result = await stub.updateSectionContent(
              sectionId,
              markdown!,
              seeded.baseVersion,
              agentId!,
            );
            return result.status;
          }),
        );
      }),
    );

    for (const sectionId of sectionIds) {
      const final = await stub.getSectionContent(sectionId, listAgent!);

      // Schema-valid: parses back into a ProseMirror doc without throwing,
      // and `.check()` (ProseMirror's own structural invariant check) passes.
      const doc = parseMarkdown(final.markdown);
      expect(() => doc.check()).not.toThrow();

      // Both disjoint concurrent edits in this section survived.
      expect(final.markdown).toContain("Item two EDITED");
      expect(final.markdown).toContain("b2 EDITED");
    }
  });
});
