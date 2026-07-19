/**
 * Hand-built "recreate transform": computes a `prosemirror-transform`
 * `Transform` (a sequence of `Step`s) that turns one ProseMirror document
 * into another (KTD3). No maintained library does this -- `prosemirror-
 * recreate-transform` is archived and `prosemirror-diff` is stale/low
 * quality; both were consulted only as reference for the general algorithmic
 * shape (a common-prefix/common-suffix diff, recursing into matched nodes),
 * not depended on.
 *
 * This does not need to recognize moves, but it must be correct AND retain
 * disjoint intent. An LCS over top-level Markdown blocks partitions separated
 * changes into independent replacement steps. Applying those hunks from the
 * end of the document backward keeps every step in the original base
 * coordinate space, which is also what conflict-range comparison needs.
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

  const startNodes: Node[] = [];
  const endNodes: Node[] = [];
  startDoc.forEach((node) => {
    startNodes.push(node);
  });
  endDoc.forEach((node) => {
    endNodes.push(node);
  });

  const lcs: number[][] = Array.from({ length: startNodes.length + 1 }, () =>
    new Array<number>(endNodes.length + 1).fill(0),
  );
  for (let i = startNodes.length - 1; i >= 0; i--) {
    for (let j = endNodes.length - 1; j >= 0; j--) {
      lcs[i]![j] = startNodes[i]!.eq(endNodes[j]!)
        ? lcs[i + 1]![j + 1]! + 1
        : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }

  const startOffsets = [0];
  for (const node of startNodes) startOffsets.push(startOffsets[startOffsets.length - 1]! + node.nodeSize);
  const endOffsets = [0];
  for (const node of endNodes) endOffsets.push(endOffsets[endOffsets.length - 1]! + node.nodeSize);

  interface Hunk {
    startFrom: number;
    startTo: number;
    endFrom: number;
    endTo: number;
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let pending: { startIndex: number; endIndex: number } | undefined;
  const flush = (): void => {
    if (!pending) return;
    hunks.push({
      startFrom: startOffsets[pending.startIndex]!,
      startTo: startOffsets[i]!,
      endFrom: endOffsets[pending.endIndex]!,
      endTo: endOffsets[j]!,
    });
    pending = undefined;
  };

  while (i < startNodes.length || j < endNodes.length) {
    if (i < startNodes.length && j < endNodes.length && startNodes[i]!.eq(endNodes[j]!)) {
      flush();
      i++;
      j++;
      continue;
    }
    pending ??= { startIndex: i, endIndex: j };
    if (j >= endNodes.length || (i < startNodes.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      i++;
    } else {
      j++;
    }
  }
  flush();

  for (const hunk of hunks.reverse()) {
    tr.replace(hunk.startFrom, hunk.startTo, endDoc.slice(hunk.endFrom, hunk.endTo));
  }
  return tr;
}
