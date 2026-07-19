/**
 * Section-level MCP tool handlers (U7): `list_sections`, `read_section`,
 * `create_section`, `update_section`, `delete_section`.
 *
 * Thin proxies to the coordinator's existing methods (U4), each gated
 * first on `assertKnownDocument` (a clear "document not found" error
 * before ever reaching the coordinator -- see `shared.ts`) and then on the
 * coordinator's own collaborator check (R15).
 */

import type { SectionIndexEntry, SectionListEntry } from "../../durable-objects/document-coordinator-do.ts";
import type { SectionSnapshot, SectionUpdateResult } from "../../durable-objects/section-do.ts";
import type { Env } from "../../types.ts";
import { assertKnownDocument } from "./shared.ts";

/** IDs and titles only -- never content (R6). */
export async function listSections(
  env: Env,
  docId: string,
  callerAgentId: string,
): Promise<SectionListEntry[]> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).listSections(callerAgentId);
}

/** Returns `{markdown, baseVersion}` for exactly `sectionId` -- sibling sections are never included (R5). */
export async function readSection(
  env: Env,
  docId: string,
  sectionId: string,
  callerAgentId: string,
): Promise<SectionSnapshot> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).getSectionContent(sectionId, callerAgentId);
}

export async function createSection(
  env: Env,
  docId: string,
  title: string,
  afterSectionId: string | undefined,
  callerAgentId: string,
): Promise<SectionIndexEntry> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).createSection(title, afterSectionId, callerAgentId);
}

/** Applies `markdown` (diffed against `baseVersion`, per KTD3) and returns the merged `{markdown, baseVersion}`. */
export async function updateSection(
  env: Env,
  docId: string,
  sectionId: string,
  markdown: string,
  baseVersion: string,
  callerAgentId: string,
): Promise<SectionUpdateResult> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).updateSectionContent(
    sectionId,
    markdown,
    baseVersion,
    callerAgentId,
  );
}

export async function deleteSection(
  env: Env,
  docId: string,
  sectionId: string,
  callerAgentId: string,
): Promise<void> {
  await assertKnownDocument(env, docId);
  return env.DOCUMENT_COORDINATOR_DO.getByName(docId).deleteSection(sectionId, callerAgentId);
}
