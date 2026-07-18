/**
 * `BaseVersion` -- the opaque cursor token callers of `section-doc.ts` pass
 * back on every write (KTD3). Internally it is an encoded Yjs `Snapshot`
 * (state vector + delete set), not a bare state vector: reconstructing a
 * past document state needs to know not just "how much of each client's
 * history to include" (the state vector) but also which of that included
 * content was already deleted by that point (the delete set) -- a bare
 * state vector alone under-specifies the historical document shape.
 *
 * Callers outside this module must never construct, inspect, or compare
 * these tokens directly -- they are handed back exactly what they were
 * given.
 */

import * as Y from "yjs";

/** Opaque version token. Treat as a black box; do not decode outside crdt/. */
export type BaseVersion = Uint8Array;

/** Capture the current version of a (gc:false) Yjs doc as a `BaseVersion`. */
export function captureVersion(ydoc: Y.Doc): BaseVersion {
  return Y.encodeSnapshot(Y.snapshot(ydoc));
}

/** @internal Decode a `BaseVersion` back into a Yjs `Snapshot`. crdt/-only. */
export function decodeVersion(baseVersion: BaseVersion): Y.Snapshot {
  return Y.decodeSnapshot(baseVersion);
}

/** Structural equality between two `BaseVersion` tokens. */
export function versionsEqual(a: BaseVersion, b: BaseVersion): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Structural "is `candidate` at least as recent as `floor`" check (U8/KTD6).
 *
 * True iff, for every client present in `floor`'s state vector, `candidate`
 * has seen at least as much of that client's history (`candidate`'s clock
 * for that client is `>= floor`'s). A single document's state vector grows
 * monotonically per client over its history, so this dominance relation is
 * exactly the test for "was `candidate` captured at-or-after `floor`" --
 * used to decide whether a caller-presented `baseVersion` is still within
 * the section's compaction retention window, since Yjs itself gives no
 * other way to detect that reconstructing an out-of-window version would
 * silently return incomplete content (see `compactSectionDoc` in
 * `section-doc.ts` for the full correctness argument).
 */
export function isAtLeastAsRecentAs(candidate: BaseVersion, floor: BaseVersion): boolean {
  const candidateSv = Y.decodeSnapshot(candidate).sv;
  const floorSv = Y.decodeSnapshot(floor).sv;
  for (const [clientId, floorClock] of floorSv) {
    const candidateClock = candidateSv.get(clientId) ?? 0;
    if (candidateClock < floorClock) return false;
  }
  return true;
}
