/**
 * Shared TypeScript types for AgentDoc.
 *
 * This file is intentionally minimal for U1 (repo scaffolding). Later units
 * (U2-U7) will extend these types as the CRDT engine, Durable Objects, and
 * MCP tool surface are implemented.
 */

import type { DocumentCoordinatorDurableObject } from "./durable-objects/document-coordinator-do.ts";
import type { RegistryDurableObject } from "./durable-objects/registry-do.ts";
import type { SectionDurableObject } from "./durable-objects/section-do.ts";
import type { AgentDocMcpServer } from "./mcp/server.ts";

/**
 * Worker environment bindings, as declared in wrangler.jsonc.
 */
export interface Env {
  /** One Durable Object instance per document section. */
  SECTION_DO: DurableObjectNamespace<SectionDurableObject>;
  /** One Durable Object instance per document, coordinating its sections. */
  DOCUMENT_COORDINATOR_DO: DurableObjectNamespace<DocumentCoordinatorDurableObject>;
  /** Singleton (always addressed via `getByName("global")`) document registry + API-key store (U7). */
  REGISTRY_DO: DurableObjectNamespace<RegistryDurableObject>;
  /** One Durable Object instance per MCP client session (Cloudflare Agents SDK `McpAgent`, U7). */
  MCP_OBJECT: DurableObjectNamespace<AgentDocMcpServer>;
  /**
   * Shared secret gating the out-of-band `/admin/agents/:agentId/api-key`
   * minting route in `src/index.ts` (KTD9: keys are generated out-of-band,
   * never through an MCP tool). Set via `wrangler secret put ADMIN_SECRET`
   * in any real deployment; wrangler.jsonc's `vars` value is a local-dev-only
   * placeholder.
   */
  ADMIN_SECRET: string;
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
