/**
 * Shared TypeScript types for AgentDoc.
 *
 * This file is intentionally minimal for U1 (repo scaffolding). Later units
 * (U2-U7) will extend these types as the CRDT engine, Durable Objects, and
 * MCP tool surface are implemented.
 */

import type { DocumentCoordinatorDurableObject } from "./durable-objects/document-coordinator-do.ts";
import type { SectionDurableObject } from "./durable-objects/section-do.ts";

/**
 * Worker environment bindings, as declared in wrangler.jsonc.
 */
export interface Env {
  /** One Durable Object instance per document section. */
  SECTION_DO: DurableObjectNamespace<SectionDurableObject>;
  /** One Durable Object instance per document, coordinating its sections. */
  DOCUMENT_COORDINATOR_DO: DurableObjectNamespace<DocumentCoordinatorDurableObject>;
}

/**
 * Placeholder shape for a single section's state, as it will be read from /
 * written to a SectionDurableObject. Fleshed out in U2/U3.
 */
export interface SectionState {
  sectionId: string;
  /** Section content as markdown (R1). */
  markdown: string;
  /** Opaque cursor token (a Yjs state vector, base64-encoded) - KTD3. */
  baseVersion: string;
}

/**
 * Placeholder shape for document-level metadata, as it will be read from /
 * written to a DocumentCoordinatorDurableObject. Fleshed out in U4.
 */
export interface DocumentMetadata {
  documentId: string;
  title: string;
  /** Agent identities explicitly permitted to access this document (R15). */
  collaborators: string[];
  sections: Array<{ sectionId: string; title: string; createdAt: number }>;
}
