/**
 * Coordination-layer MCP tool handlers (U7): `claim_section`,
 * `release_section`, `read_claims`, `get_awareness_state`, and `heartbeat`.
 *
 * Thin proxies to the coordinator's existing methods (U5), each gated
 * first on `assertKnownDocument` and then on the coordinator's own
 * collaborator check (R15).
 *
 * `heartbeat` is not in U7's originally-listed `coordination.ts` tool set,
 * but is added here because without it there is no way for an agent that
 * isn't actively reading/claiming/writing a section to register or refresh
 * its presence (R9) -- `getSectionContent`/`updateSectionContent`/
 * `claimSection` all touch presence as a side effect, but an idle-but-still-
 * connected agent needs an explicit way to say "I'm still here" between
 * those calls, which is exactly what the coordinator's existing (U5-built,
 * U5-tested) `heartbeat` RPC method is for.
 */

import type {
  PresenceSnapshot,
  SectionClaim,
} from "../../durable-objects/document-coordinator-do.ts";
import type { Env } from "../../types.ts";
import { assertKnownDocument } from "./shared.ts";

export async function claimSection(
  env: Env,
  docId: string,
  sectionId: string,
  callerAgentId: string,
): Promise<void> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).claimSection(sectionId, callerAgentId);
}

export async function releaseSection(
  env: Env,
  docId: string,
  sectionId: string,
  callerAgentId: string,
): Promise<void> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).releaseSection(sectionId, callerAgentId);
}

/** Current claim state across every claimed section in the document (R8). */
export async function readClaims(env: Env, docId: string, callerAgentId: string): Promise<SectionClaim[]> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).readClaims(callerAgentId);
}

/** Document-wide presence/awareness: who's connected and what they're doing (R9). */
export async function getAwarenessState(
  env: Env,
  docId: string,
  callerAgentId: string,
): Promise<PresenceSnapshot[]> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).getAwarenessState(callerAgentId);
}

/** Registers/refreshes the calling agent's presence (R9). See the module comment for why this tool was added beyond U7's original list. */
export async function heartbeat(env: Env, docId: string, callerAgentId: string): Promise<void> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).heartbeat(callerAgentId);
}
