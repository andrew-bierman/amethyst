/**
 * Document-level MCP tool handlers: `create_document`, `list_documents`,
 * `get_document_metadata`, and `add_collaborator`.
 *
 * Plain, directly callable, well-typed async functions, `env` first and
 * `callerAgentId` last. The live MCP server (`src/mcp/server.ts`) now
 * reaches the same operations through the transport-neutral
 * `AmethystApplication` layer; these handlers remain the direct-call
 * surface exercised by the tool tests.
 *
 * `add_collaborator` is not in U7's originally-listed `documents.ts` tool
 * set, but is added here as the necessary counterpart to `create_document`
 * for the registry gap-resolution (see the U7 report / `registry-do.ts`'s
 * module comment): without it, a document's collaborator list -- and thus
 * `list_documents` -- could only ever contain the document's original
 * creator, which would make the collaborator model effectively unusable.
 * It proxies to the coordinator's existing `addCollaborator` (U4), which
 * already enforces R15 (only an existing collaborator may add another).
 */

import type { DocumentMetadataSnapshot } from "../../durable-objects/document-coordinator-do.ts";
import type { DocumentRegistryEntry } from "../../durable-objects/registry-do.ts";
import type { Env } from "../../types.ts";
import { assertKnownDocument, REGISTRY_NAME } from "./shared.ts";

export interface CreatedDocument {
  docId: string;
  title: string;
}

/**
 * Creates a fresh document: mints a docId, bootstraps its coordinator DO
 * with `setTitle` + `addCollaborator(callerAgentId)` (per U4's existing
 * bootstrap rule -- the first collaborator on an empty document may add
 * itself unconditionally), and registers it in the global registry so
 * `list_documents` can find it.
 */
export async function createDocument(
  env: Env,
  title: string,
  callerAgentId: string,
): Promise<CreatedDocument> {
  const docId = crypto.randomUUID();
  const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);

  await coordinator.setTitle(title, callerAgentId);
  await coordinator.addCollaborator(callerAgentId, callerAgentId);

  const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
  await registry.registerDocument(docId, title, callerAgentId);

  return { docId, title };
}

/**
 * Documents `callerAgentId` collaborates on (R15), sourced entirely from
 * the registry -- never by enumerating every coordinator DO.
 */
export async function listDocuments(env: Env, callerAgentId: string): Promise<DocumentRegistryEntry[]> {
  const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
  return registry.listDocuments(callerAgentId);
}

/** Proxies to the coordinator's `getMetadata` -- collaborator-gated there (R15), content-free (R6). */
export async function getDocumentMetadata(
  env: Env,
  docId: string,
  callerAgentId: string,
): Promise<DocumentMetadataSnapshot> {
  await assertKnownDocument(env, docId);
  const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
  return coordinator.getMetadata(callerAgentId);
}

/**
 * Adds `agentId` to `docId`'s collaborator list: proxies to the
 * coordinator's existing `addCollaborator` (collaborator-gated there, R15)
 * and mirrors the change into the registry so `agentId`'s own
 * `list_documents` call reflects it afterwards.
 */
export async function addCollaborator(
  env: Env,
  docId: string,
  agentId: string,
  callerAgentId: string,
): Promise<void> {
  await assertKnownDocument(env, docId);
  const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
  await coordinator.addCollaborator(agentId, callerAgentId);

  const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
  await registry.addCollaborator(docId, agentId);
}
