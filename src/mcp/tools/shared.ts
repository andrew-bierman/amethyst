/**
 * Shared plumbing for the document/section/coordination MCP tool handlers
 * (U7): the registry's well-known singleton name, and a "does this document
 * even exist" gate used before proxying to a `DocumentCoordinatorDurableObject`.
 */

import type { Env } from "../../types.ts";

/** Well-known singleton name the registry Durable Object is always addressed by (`env.REGISTRY_DO.getByName(REGISTRY_NAME)`). See `src/durable-objects/registry-do.ts`. */
export const REGISTRY_NAME = "global";

/**
 * Thrown when `docId` was never created via `create_document` (i.e. never
 * registered). Distinguishes "this document doesn't exist" from "you're
 * not a collaborator on this real document" (`NotCollaboratorError`, thrown
 * by the coordinator) -- the coordinator alone can't tell the two apart,
 * since a docId nobody ever created still lazily instantiates a
 * `DocumentCoordinatorDurableObject` with an empty collaborator list.
 */
export class DocumentNotFoundError extends Error {
  constructor(docId: string) {
    super(`Document "${docId}" was not found.`);
    this.name = "DocumentNotFoundError";
  }
}

/**
 * Throws `DocumentNotFoundError` unless `docId` is a registered document,
 * checked against the registry BEFORE any coordinator or SectionDO call.
 */
export async function assertKnownDocument(env: Env, docId: string): Promise<void> {
  // A blank docId can never be registered; reject it without a registry
  // round-trip so malformed callers get the same clear not-found error.
  if (!docId?.trim()) throw new DocumentNotFoundError(docId);
  const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
  const known = await registry.hasDocument(docId);
  if (!known) throw new DocumentNotFoundError(docId);
}
