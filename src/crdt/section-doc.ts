/**
 * One section's Yjs-backed ProseMirror document (U2 / KTD1 / KTD3).
 *
 * A `SectionDoc` wraps a single `Y.Doc`/`Y.XmlFragment` pair, bound via
 * `y-prosemirror`'s headless conversion utilities (no live `EditorView` is
 * ever instantiated). `applyMarkdown` is the core convergence function: it
 * diffs the agent's incoming markdown against a reconstruction of the
 * section as of the agent's own `baseVersion` (never the live current
 * state -- see KTD3's correctness note), then merges the resulting edit
 * into the live document so that Yjs's structural sync (`updateYFragment`,
 * the same function `y-prosemirror`'s `ySyncPlugin` uses internally) can
 * combine it with any concurrent write without losing either side.
 */

import type { Node } from "prosemirror-model";
import { Transform } from "prosemirror-transform";
import {
  initProseMirrorDoc,
  prosemirrorToYXmlFragment,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror";
import * as Y from "yjs";
import { markdownSchema, parseMarkdown, renderMarkdownDoc } from "./markdown-schema.ts";
import { recreateTransform } from "./recreate-transform.ts";
import { type BaseVersion, captureVersion, decodeVersion } from "./state-vector.ts";

export type { BaseVersion } from "./state-vector.ts";

// `BindingMetadata` (the `{mapping, isOMark}` shape `updateYFragment` needs)
// is declared in y-prosemirror's `plugins/sync-plugin` module but not
// re-exported from the package root, so it's derived here via `ReturnType`
// rather than imported directly.
type BindingMetadata = ReturnType<typeof initProseMirrorDoc>["meta"];

/** The Y.XmlFragment key every SectionDoc stores its content under. */
const XML_FRAGMENT_KEY = "prosemirror";

export interface SectionDoc {
  readonly ydoc: Y.Doc;
  readonly fragment: Y.XmlFragment;
}

/**
 * Create a new section, seeded with `initialMarkdown` (default: empty).
 *
 * GC is disabled on the underlying `Y.Doc`: `applyMarkdown`'s base-version
 * reconstruction needs full history (tombstones included) to remain valid,
 * per the plan's Risks & Dependencies note on Yjs's default garbage
 * collection discarding tombstones over time. The storage-growth trade-off
 * this implies is deferred to KTD6's compaction routine (U3/U8).
 */
export function createSectionDoc(initialMarkdown = ""): SectionDoc {
  const ydoc = new Y.Doc({ gc: false });
  const fragment = ydoc.getXmlFragment(XML_FRAGMENT_KEY);
  const doc = parseMarkdown(initialMarkdown);
  prosemirrorToYXmlFragment(doc, fragment);
  return { ydoc, fragment };
}

/** The section's current version, to be echoed back on the next write. */
export function getBaseVersion(section: SectionDoc): BaseVersion {
  return captureVersion(section.ydoc);
}

/**
 * Serialize a section's full Yjs state for durable storage (KTD6/U3). This is
 * a complete encoded update (`Y.encodeStateAsUpdate`), not a snapshot -- it
 * includes tombstone history, which `reconstructAtVersion` needs to remain
 * valid (see `createSectionDoc`'s GC note).
 */
export function encodeSectionDoc(section: SectionDoc): Uint8Array {
  return Y.encodeStateAsUpdate(section.ydoc);
}

/**
 * Reconstruct a `SectionDoc` from a previously `encodeSectionDoc`-produced
 * update. Unlike `createSectionDoc`, this does NOT seed any content -- the
 * encoded update already fully describes the fragment's history, and
 * applying it to a freshly-seeded doc would merge two independent sets of
 * inserts instead of restoring the original one.
 */
export function decodeSectionDoc(update: Uint8Array): SectionDoc {
  const ydoc = new Y.Doc({ gc: false });
  Y.applyUpdate(ydoc, update);
  const fragment = ydoc.getXmlFragment(XML_FRAGMENT_KEY);
  return { ydoc, fragment };
}

/**
 * Compact a section's history down to a bounded retention window (KTD6/U8).
 *
 * Yjs's tombstone garbage collection is all-or-nothing per pass: a `gc:
 * true` doc discards content for EVERY item currently marked deleted, not
 * just ones older than some cutoff. To get a genuine bounded *retention
 * window* -- rather than "no history at all" (breaks `applyMarkdown`'s
 * base-versioned merge) or "unbounded history forever" (the storage-growth
 * problem this unit exists to fix) -- this function:
 *
 *  1. Reconstructs the doc exactly as it existed at `retentionBoundary`
 *     into a FRESH `gc: true` doc. Integrating that snapshot's structs runs
 *     Yjs's normal GC pass over them, permanently discarding the content of
 *     anything already deleted by that point (only their tombstone
 *     placeholders remain -- sufficient for position/clock bookkeeping,
 *     never needed for content).
 *  2. Re-applies everything the LIVE doc has done since `retentionBoundary`
 *     on top, with GC switched back off first -- so every deletion that
 *     happened at-or-after the boundary keeps its full tombstone history
 *     (recoverable), while only history strictly older than the boundary is
 *     reclaimed.
 *
 * Correctness argument: reconstructing any version `v` only ever needs (a)
 * the content of items not-yet-deleted as of `v`, and (b) the mere FACT
 * (never the content) of items already deleted as of `v`. Deletions are
 * permanent and monotonic in Yjs, so any item deleted at-or-before
 * `retentionBoundary` is ALSO deleted as of every `v` that is at-or-after
 * `retentionBoundary` -- meaning its content is never needed to reconstruct
 * such a `v`, and discarding it here is safe for every version this
 * function is meant to keep serving.
 *
 * This is exactly why callers MUST reject (or clamp) any `baseVersion` that
 * does not dominate `retentionBoundary` (`isAtLeastAsRecentAs` in
 * `state-vector.ts`) BEFORE calling `applyMarkdown`/`diffSince` against a
 * compacted section: Yjs has no way to signal "this snapshot needed content
 * that's been GC'd" -- a GC'd item just silently renders as absent, so an
 * out-of-window request would return an incomplete result rather than an
 * error. See `src/durable-objects/section-do.ts` for where that check and
 * this function's periodic invocation (via the Alarms API) live.
 */
export function compactSectionDoc(section: SectionDoc, retentionBoundary: BaseVersion): SectionDoc {
  const boundarySnapshot = decodeVersion(retentionBoundary);
  const boundaryDoc = Y.createDocFromSnapshot(section.ydoc, boundarySnapshot, new Y.Doc({ gc: true }));

  // Bring the compacted doc up to the live doc's current state. Computed
  // AFTER the GC pass above (via boundaryDoc's own resulting state vector,
  // which mirrors `retentionBoundary`'s), so this update carries exactly
  // what's new since the boundary -- applied with GC off, so it's retained
  // with full tombstone history rather than being GC'd again immediately.
  const sinceBoundary = Y.encodeStateAsUpdate(section.ydoc, Y.encodeStateVector(boundaryDoc));
  boundaryDoc.gc = false;
  Y.applyUpdate(boundaryDoc, sinceBoundary);

  const fragment = boundaryDoc.getXmlFragment(XML_FRAGMENT_KEY);
  return { ydoc: boundaryDoc, fragment };
}

/** Reconstruct the section's live ProseMirror doc, plus a fresh y-prosemirror
 * binding `meta` (mapping) describing it -- needed by `updateYFragment`. */
function initLiveDoc(section: SectionDoc): { doc: Node; meta: BindingMetadata } {
  const { doc, meta } = initProseMirrorDoc(section.fragment, markdownSchema);
  return { doc, meta };
}

/** The section's current content as a live ProseMirror node. */
export function getLiveDoc(section: SectionDoc): Node {
  return yXmlFragmentToProseMirrorRootNode(section.fragment, markdownSchema);
}

/** Serialize the section's live document to markdown (KTD1). */
export function renderMarkdown(section: SectionDoc): string {
  return renderMarkdownDoc(getLiveDoc(section));
}

/**
 * Reconstruct the ProseMirror doc as it existed at `baseVersion`, via a Yjs
 * snapshot -- NOT the live doc. This is the critical correctness property
 * from KTD3: it lets `applyMarkdown` diff against what the calling agent
 * actually last saw, not whatever has changed since.
 */
function reconstructAtVersion(section: SectionDoc, baseVersion: BaseVersion): Node {
  const snapshot = decodeVersion(baseVersion);
  const snapshotYDoc = Y.createDocFromSnapshot(section.ydoc, snapshot);
  const snapshotFragment = snapshotYDoc.getXmlFragment(XML_FRAGMENT_KEY);
  return yXmlFragmentToProseMirrorRootNode(snapshotFragment, markdownSchema);
}

/**
 * Rebase the agent's base-anchored edit onto the live document.
 *
 * `agentTransform` was computed as `baseDoc -> targetDoc` (the agent's
 * intent, expressed relative to the version it read). If nothing else has
 * changed since (`liveDoc` equals `baseDoc`), that intent already IS the
 * result. Otherwise, `concurrentTransform` (`baseDoc -> liveDoc`) captures
 * what other agents' writes already did since base; its `Mapping` is used
 * to rebase each of the agent's steps (via `Step.map`, the standard
 * ProseMirror technique also used by `prosemirror-collab`) into the live
 * document's coordinate space before applying them. Directly overlapping
 * ranges, an unmappable step, or a failed application produce an explicit
 * `MarkdownConflictError`; no part of an agent's intent is silently skipped.
 * Disjoint edits survive, and identical intent is already satisfied.
 */
interface ChangedRange {
  from: number;
  to: number;
}

function changedRanges(transform: Transform): ChangedRange[] {
  const ranges: ChangedRange[] = [];
  for (const step of transform.steps) {
    step.getMap().forEach((oldStart, oldEnd) => {
      ranges.push({ from: oldStart, to: oldEnd });
    });
  }
  return ranges;
}

function rangesOverlap(left: ChangedRange, right: ChangedRange): boolean {
  const leftIsInsertion = left.from === left.to;
  const rightIsInsertion = right.from === right.to;

  if (leftIsInsertion && rightIsInsertion) return left.from === right.from;
  if (leftIsInsertion) return left.from > right.from && left.from < right.to;
  if (rightIsInsertion) return right.from > left.from && right.from < left.to;
  return Math.max(left.from, right.from) < Math.min(left.to, right.to);
}

/**
 * An agent's base-relative intent could not be safely mapped over changes
 * that landed after it read the section. The live document is left exactly
 * unchanged; callers recover by re-reading and deliberately re-applying the
 * intent against the returned current version.
 */
export class MarkdownConflictError extends Error {
  readonly code = "overlapping_changes" as const;
  readonly recovery = "re_read_and_retry" as const;
  readonly currentMarkdown: string;
  readonly currentBaseVersion: BaseVersion;

  constructor(currentMarkdown: string, currentBaseVersion: BaseVersion) {
    super(
      "This edit overlaps changes made since its baseVersion and cannot be merged without guessing. " +
        "Re-read the section and retry against the current baseVersion.",
    );
    this.name = "MarkdownConflictError";
    this.currentMarkdown = currentMarkdown;
    this.currentBaseVersion = currentBaseVersion;
  }
}

function rebaseOntoLive(
  section: SectionDoc,
  baseDoc: Node,
  liveDoc: Node,
  targetDoc: Node,
  agentTransform: Transform,
): Node {
  if (baseDoc.eq(liveDoc)) return agentTransform.doc;
  // Another writer already produced the exact requested semantic document.
  // Treat this as satisfied intent rather than manufacturing a conflict.
  if (targetDoc.eq(liveDoc)) return liveDoc;

  const concurrentTransform = recreateTransform(baseDoc, liveDoc);
  const agentRanges = changedRanges(agentTransform);
  const concurrentRanges = changedRanges(concurrentTransform);
  if (agentRanges.some((agent) => concurrentRanges.some((concurrent) => rangesOverlap(agent, concurrent)))) {
    throw new MarkdownConflictError(renderMarkdownDoc(liveDoc), getBaseVersion(section));
  }
  const mapping = concurrentTransform.mapping.slice();

  const tr = new Transform(liveDoc);
  for (const step of agentTransform.steps) {
    const mapped = step.map(mapping);
    if (!mapped) {
      throw new MarkdownConflictError(renderMarkdownDoc(liveDoc), getBaseVersion(section));
    }
    const result = tr.maybeStep(mapped);
    if (result.failed || !result.doc) {
      throw new MarkdownConflictError(renderMarkdownDoc(liveDoc), getBaseVersion(section));
    }
    mapping.appendMap(mapped.getMap());
  }
  return tr.doc;
}

/** The result of a successful `applyMarkdown` merge. */
export interface ApplyMarkdownResult {
  /** The section's new `baseVersion`, to be echoed back by the caller on its next write. */
  baseVersion: BaseVersion;
  /** The merged document's markdown, equivalent to `renderMarkdown(section)` after this call -- returned directly so callers don't have to re-walk the just-updated Y.XmlFragment to get it. */
  markdown: string;
}

/**
 * The core convergence function (KTD3). Diffs `newMarkdown` against the
 * section as it existed at `baseVersion` (reconstructed from a snapshot,
 * never the live doc), rebases that edit onto whatever the live document
 * currently is, and pushes the result into the live Y.XmlFragment via
 * `updateYFragment` -- `y-prosemirror`'s own structural sync mechanism, so
 * unaffected/concurrent content keeps its underlying Yjs item identity.
 *
 * `markdown` is serialized directly from `finalDoc` (the merged node this
 * function already built) rather than by re-reading the live fragment back
 * out afterward -- the two are equivalent by construction (`updateYFragment`
 * syncs the fragment to match `finalDoc`), so this avoids walking the same
 * tree twice for one call.
 */
export function applyMarkdown(
  section: SectionDoc,
  baseVersion: BaseVersion,
  newMarkdown: string,
): ApplyMarkdownResult {
  const baseDoc = reconstructAtVersion(section, baseVersion);
  const { doc: liveDoc, meta } = initLiveDoc(section);
  const targetDoc = parseMarkdown(newMarkdown);

  const agentTransform = recreateTransform(baseDoc, targetDoc);
  const finalDoc = rebaseOntoLive(section, baseDoc, liveDoc, targetDoc, agentTransform);
  const markdown = renderMarkdownDoc(finalDoc);

  updateYFragment(section.ydoc, section.fragment, finalDoc, meta);

  return { baseVersion: getBaseVersion(section), markdown };
}

/**
 * Markdown-level unified diff of what changed in the section since
 * `baseVersion` (KTD5): reconstructs the doc at that version, serializes
 * both it and the live doc to markdown, and diffs the resulting text --
 * never raw Yjs updates or ProseMirror node structures.
 */
export function diffSince(section: SectionDoc, baseVersion: BaseVersion): string {
  return diffAgainstMarkdown(section, baseVersion, renderMarkdown(section));
}

/**
 * Same as `diffSince`, but takes the "current" side's markdown directly
 * instead of re-rendering it from `section` -- for callers (e.g.
 * `SectionDurableObject`'s change-broadcast) that already have it on hand
 * from a just-completed `applyMarkdown` call.
 */
export function diffAgainstMarkdown(
  section: SectionDoc,
  baseVersion: BaseVersion,
  currentMarkdown: string,
): string {
  const oldMarkdown = renderMarkdownDoc(reconstructAtVersion(section, baseVersion));
  return unifiedLineDiff(oldMarkdown, currentMarkdown);
}

/** Minimal LCS-based unified line diff (`+`/`-`/` ` prefixed lines). */
function unifiedLineDiff(before: string, after: string): string {
  const a = before.length ? before.split("\n") : [];
  const b = after.length ? after.split("\n") : [];
  const n = a.length;
  const m = b.length;

  // lcs[i][j] = length of the LCS of a[i:] and b[j:]
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }

  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      lines.push(`- ${a[i]}`);
      i++;
    } else {
      lines.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < n) lines.push(`- ${a[i++]}`);
  while (j < m) lines.push(`+ ${b[j++]}`);
  return lines.join("\n");
}
