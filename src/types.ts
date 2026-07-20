/**
 * Shared TypeScript types for Amethyst: the Worker environment bindings only.
 * Per-domain result shapes (a section's content/version, document metadata,
 * etc.) live alongside the Durable Object/tool code that defines them, e.g.
 * `SectionSnapshot` in `durable-objects/section-do.ts`.
 */

import type { DocumentCoordinatorDurableObject } from "./durable-objects/document-coordinator-do.ts";
import type { RegistryDurableObject } from "./durable-objects/registry-do.ts";
import type { SectionDurableObject } from "./durable-objects/section-do.ts";
import type { AmethystMcpServer } from "./mcp/server.ts";

/**
 * Worker environment bindings, as declared in wrangler.jsonc.
 */
export interface Env {
  /** Better Auth human identities, sessions, organizations, and memberships. */
  AUTH_DB?: D1Database;
  /** Session-signing secret; required before the human auth routes are enabled. */
  BETTER_AUTH_SECRET?: string;
  /** Canonical public Worker origin used for auth callbacks and redirects. */
  BETTER_AUTH_URL?: string;
  /** Cloudflare Email Service binding used for verification and invitations. */
  EMAIL?: SendEmail;
  /** Verified sender address on the onboarded Cloudflare Email domain. */
  AUTH_EMAIL_FROM?: string;
  /** Public web application origin used in organization invitation links. */
  AMETHYST_APP_URL?: string;
  /** Comma-separated emails permitted to bootstrap private-beta tenants. */
  AUTH_BETA_OWNER_EMAILS?: string;
  /** One Durable Object instance per document section. */
  SECTION_DO: DurableObjectNamespace<SectionDurableObject>;
  /** One Durable Object instance per document, coordinating its sections. */
  DOCUMENT_COORDINATOR_DO: DurableObjectNamespace<DocumentCoordinatorDurableObject>;
  /** Singleton (always addressed via `getByName("global")`) document registry + API-key store (U7). */
  REGISTRY_DO: DurableObjectNamespace<RegistryDurableObject>;
  /** One Durable Object instance per MCP client session (Cloudflare Agents SDK `McpAgent`, U7). */
  MCP_OBJECT: DurableObjectNamespace<AmethystMcpServer>;
  /** Required secret for the environment-scoped operator HTTP plane. */
  ADMIN_SECRET: string;
  AMETHYST_ENV: "local" | "staging" | "production";
  WRITE_ENABLED: "true" | "false";
  MINTING_ENABLED: "true" | "false";
  REALTIME_ENABLED: "true" | "false";
  MAX_REQUEST_BYTES: string;
  MAX_SECTION_BYTES: string;
  MAX_DOCUMENT_SECTIONS: string;
}
