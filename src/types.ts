/**
 * Shared TypeScript types for AgentDoc: the Worker environment bindings only.
 * Per-domain result shapes (a section's content/version, document metadata,
 * etc.) live alongside the Durable Object/tool code that defines them, e.g.
 * `SectionSnapshot` in `durable-objects/section-do.ts`.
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
