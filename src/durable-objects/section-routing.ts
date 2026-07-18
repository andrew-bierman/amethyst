/**
 * `${docId}:${sectionId}` naming convention for routing to a SectionDO
 * instance (KTD2). Shared so `DocumentCoordinatorDurableObject` and
 * `src/mcp/tools/change-awareness.ts` (which opens a WebSocket directly to a
 * SectionDO, bypassing the coordinator's own RPC proxy) can never drift out
 * of sync on how a SectionDO's name is derived.
 */
export function sectionDoName(docId: string, sectionId: string): string {
  return `${docId}:${sectionId}`;
}
