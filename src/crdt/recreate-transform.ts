/**
 * Hand-built "recreate transform": computes a `prosemirror-transform`
 * `Transform` (a sequence of `Step`s) that turns one ProseMirror document
 * into another (KTD3). No maintained library does this -- `prosemirror-
 * recreate-transform` is archived and `prosemirror-diff` is stale/low
 * quality; both were consulted only as reference for the general algorithmic
 * shape (a common-prefix/common-suffix diff, recursing into matched nodes),
 * not depended on.
 *
 * This does not need to be a minimal/semantic diff (e.g. recognizing a moved
 * paragraph) -- it needs to be CORRECT: `recreateTransform(a, b).doc.eq(b)`
 * must always hold. Correctness here rests entirely on
 * `Fragment.findDiffStart`/`findDiffEnd`, two `prosemirror-model` primitives
 * that already recurse through matching (same-markup) child nodes to find
 * the tightest common-prefix/common-suffix boundary, down to individual
 * characters inside a shared text node. Given that boundary, a single
 * `Transform.replace` from the start of the difference to the end
 * necessarily produces exactly `b`, because everything before the boundary
 * and everything after it, by construction, is already identical between
 * the two documents.
 */

import type { Node } from "prosemirror-model";
import { Transform } from "prosemirror-transform";

/**
 * Compute a `Transform` that turns `startDoc` into `endDoc`.
 *
 * The two documents must share a schema (in practice: both produced by
 * `markdownSchema`). If they are already equal, the returned transform has
 * zero steps.
 */
export function recreateTransform(startDoc: Node, endDoc: Node): Transform {
  const tr = new Transform(startDoc);
  if (startDoc.eq(endDoc)) return tr;

  const start = startDoc.content.findDiffStart(endDoc.content);
  if (start == null) {
    // Content is identical; nothing to do (the `eq` check above should
    // already have caught this, but `findDiffStart` is the authority here).
    return tr;
  }

  const diffEnd = startDoc.content.findDiffEnd(endDoc.content);
  if (!diffEnd) return tr;

  let { a: endInStart, b: endInEnd } = diffEnd;
  // findDiffStart/findDiffEnd are computed independently (from the front and
  // from the back respectively); for content with a repeated run adjacent to
  // the change (e.g. a shared space/character that both scans can claim),
  // they can disagree about where the "middle" begins/ends, putting an end
  // boundary before the start boundary. Because the backward scan advances
  // both fragments in lockstep (one matched character at a time), the fix
  // is to give back the same number of characters in BOTH fragments, not
  // just clamp one side independently (which would misalign the two docs'
  // matched suffixes and corrupt the resulting slice).
  if (endInStart < start) {
    const delta = start - endInStart;
    endInStart = start;
    endInEnd += delta;
  }
  if (endInEnd < start) {
    const delta = start - endInEnd;
    endInEnd = start;
    endInStart += delta;
  }

  const slice = endDoc.slice(start, endInEnd);
  tr.replace(start, endInStart, slice);
  return tr;
}
