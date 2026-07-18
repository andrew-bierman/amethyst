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

import * as Y from "yjs";
import {
  initProseMirrorDoc,
  prosemirrorToYXmlFragment,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror";
import { Transform } from "prosemirror-transform";
import type { Node } from "prosemirror-model";
import { markdownSchema, parseMarkdown, renderMarkdownDoc } from "./markdown-schema.ts";
import { recreateTransform } from "./recreate-transform.ts";
import { captureVersion, decodeVersion, type BaseVersion } from "./state-vector.ts";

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
 * document's coordinate space before applying them. A step that maps onto
 * a region genuinely overlapping a concurrent edit may fail to apply and is
 * simply skipped -- an acceptable, documented edge case (KTD3) for directly
 * conflicting edits; disjoint edits (the common case) always survive.
 */
function rebaseOntoLive(baseDoc: Node, liveDoc: Node, agentTransform: Transform): Node {
  if (baseDoc.eq(liveDoc)) return agentTransform.doc;

  const concurrentTransform = recreateTransform(baseDoc, liveDoc);
  const mapping = concurrentTransform.mapping.slice();

  const tr = new Transform(liveDoc);
  for (const step of agentTransform.steps) {
    const mapped = step.map(mapping);
    if (!mapped) continue;
    const result = tr.maybeStep(mapped);
    if (result.doc) mapping.appendMap(mapped.getMap());
  }
  return tr.doc;
}

/**
 * The core convergence function (KTD3). Diffs `newMarkdown` against the
 * section as it existed at `baseVersion` (reconstructed from a snapshot,
 * never the live doc), rebases that edit onto whatever the live document
 * currently is, and pushes the result into the live Y.XmlFragment via
 * `updateYFragment` -- `y-prosemirror`'s own structural sync mechanism, so
 * unaffected/concurrent content keeps its underlying Yjs item identity.
 *
 * Returns the section's new `baseVersion`, to be echoed back by the caller
 * on its next write.
 */
export function applyMarkdown(section: SectionDoc, baseVersion: BaseVersion, newMarkdown: string): BaseVersion {
  const baseDoc = reconstructAtVersion(section, baseVersion);
  const { doc: liveDoc, meta } = initLiveDoc(section);
  const targetDoc = parseMarkdown(newMarkdown);

  const agentTransform = recreateTransform(baseDoc, targetDoc);
  const finalDoc = rebaseOntoLive(baseDoc, liveDoc, agentTransform);

  updateYFragment(section.ydoc, section.fragment, finalDoc, meta);

  return getBaseVersion(section);
}

/**
 * Markdown-level unified diff of what changed in the section since
 * `baseVersion` (KTD5): reconstructs the doc at that version, serializes
 * both it and the live doc to markdown, and diffs the resulting text --
 * never raw Yjs updates or ProseMirror node structures.
 */
export function diffSince(section: SectionDoc, baseVersion: BaseVersion): string {
  const oldMarkdown = renderMarkdownDoc(reconstructAtVersion(section, baseVersion));
  const newMarkdown = renderMarkdown(section);
  return unifiedLineDiff(oldMarkdown, newMarkdown);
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
      lines.push("  " + a[i]);
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      lines.push("- " + a[i]);
      i++;
    } else {
      lines.push("+ " + b[j]);
      j++;
    }
  }
  while (i < n) lines.push("- " + a[i++]);
  while (j < m) lines.push("+ " + b[j++]);
  return lines.join("\n");
}
