import { z } from "zod";
import type { TenantRole } from "../auth/permissions.ts";
import { type TenantId, tenantIdSchema } from "../auth/tenant.ts";

/** Stable principal and resource identifiers accepted at the public boundary. */
export const identifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "must be a portable identifier");
export const externalPrincipalSchema = identifierSchema.refine((value) => !value.startsWith("browser:"), {
  message: "browser identities are server managed",
});

export const titleSchema = z.string().trim().min(1).max(500);
export const documentRoleSchema = z.enum(["owner", "editor", "viewer"]);
export const collaboratorRoleSchema = z.enum(["editor", "viewer"]);
export type DocumentRole = z.infer<typeof documentRoleSchema>;

export type DocumentCapability =
  | "document:read"
  | "document:edit"
  | "document:administer"
  | "document:delete"
  | "document:mark-ready"
  | "section:read"
  | "section:edit"
  | "section:administer"
  | "coordination:participate";

/** Checked-in role contract shared by every transport adapter. */
export const ROLE_CAPABILITIES = {
  owner: [
    "document:read",
    "document:edit",
    "document:administer",
    "document:delete",
    "document:mark-ready",
    "section:read",
    "section:edit",
    "section:administer",
    "coordination:participate",
  ],
  editor: ["document:read", "document:edit", "section:read", "section:edit", "coordination:participate"],
  viewer: ["document:read", "section:read"],
} as const satisfies Record<DocumentRole, readonly DocumentCapability[]>;

export function roleHasCapability(role: DocumentRole, capability: DocumentCapability): boolean {
  return (ROLE_CAPABILITIES[role] as readonly DocumentCapability[]).includes(capability);
}

export interface CallerContext {
  /** Immutable tenant authority established by authentication, never request input. */
  tenantId: TenantId;
  principalId: string;
  authentication: "api-key" | "browser-session" | "human-session" | "internal";
  sessionId?: string;
  /** Better Auth organization role; present only for verified human sessions. */
  tenantRole?: TenantRole;
  /** Browser sessions are capability credentials for exactly one document. */
  documentScope?: string;
  /** Server-generated request correlation metadata; never accepted from public input. */
  requestId?: string;
  /** Diagnostic transport attribution; never used for authorization. */
  surface?: "web" | "mcp" | "rest" | "sdk";
}

export { tenantIdSchema };

export const documentIdInputSchema = z.object({ docId: identifierSchema }).strict();
export const sectionIdInputSchema = documentIdInputSchema.extend({ sectionId: identifierSchema }).strict();
export const operationIdSchema = identifierSchema;
export const tenantAgentCredentialInputSchema = z
  .object({ agentId: identifierSchema, reason: z.string().trim().min(1).max(500) })
  .strict();
export const createDocumentInputSchema = z
  .object({ title: titleSchema, operationId: operationIdSchema })
  .strict();
export const addCollaboratorInputSchema = documentIdInputSchema
  .extend({
    agentId: externalPrincipalSchema,
    role: collaboratorRoleSchema.default("editor"),
  })
  .strict();
export const removeCollaboratorInputSchema = documentIdInputSchema
  .extend({ agentId: identifierSchema })
  .strict();
export const transferOwnershipInputSchema = documentIdInputSchema
  .extend({
    newOwnerAgentId: externalPrincipalSchema,
  })
  .strict();
export const createBrowserInviteInputSchema = documentIdInputSchema
  .extend({
    principalId: identifierSchema,
    role: collaboratorRoleSchema,
    expiresInSeconds: z.number().int().min(60).max(86_400),
  })
  .strict();
export const exchangeBrowserInviteInputSchema = z
  .object({ inviteToken: z.string().min(40).max(256) })
  .strict();
export const createSectionInputSchema = documentIdInputSchema
  .extend({
    title: titleSchema,
    afterSectionId: identifierSchema.optional(),
  })
  .strict();
export const updateSectionInputSchema = sectionIdInputSchema
  .extend({
    markdown: z.string(),
    baseVersion: z.string().min(1).max(65_536),
  })
  .strict();
export const diffSinceInputSchema = sectionIdInputSchema
  .extend({
    baseVersion: z.string().min(1).max(65_536),
  })
  .strict();
export const documentEventsInputSchema = documentIdInputSchema
  .extend({ afterCursor: z.number().int().min(0) })
  .strict();

export const PUBLIC_OPERATIONS = {
  mint_tenant_agent_credential: ["rest", "sdk"],
  rotate_tenant_agent_credential: ["rest", "sdk"],
  revoke_tenant_agent_credential: ["rest", "sdk"],
  create_browser_invite: ["rest", "sdk", "web"],
  exchange_browser_invite: ["rest", "web"],
  logout_browser_session: ["rest", "web"],
  create_document: ["mcp", "rest", "sdk", "web"],
  list_documents: ["mcp", "rest", "sdk", "web"],
  get_document_metadata: ["mcp", "rest", "sdk", "web"],
  get_markdown_projection: ["rest", "sdk", "web"],
  add_collaborator: ["mcp", "rest", "sdk", "web"],
  remove_collaborator: ["mcp", "rest", "sdk", "web"],
  transfer_ownership: ["mcp", "rest", "sdk", "web"],
  list_sections: ["mcp", "rest", "sdk", "web"],
  read_section: ["mcp", "rest", "sdk", "web"],
  create_section: ["mcp", "rest", "sdk", "web"],
  update_section: ["mcp", "rest", "sdk", "web"],
  delete_section: ["mcp", "rest", "sdk", "web"],
  claim_section: ["mcp", "rest", "sdk", "web"],
  release_section: ["mcp", "rest", "sdk", "web"],
  read_claims: ["mcp", "rest", "sdk", "web"],
  get_awareness_state: ["mcp", "rest", "sdk", "web"],
  heartbeat: ["mcp", "rest", "sdk", "web"],
  get_diff_since: ["mcp", "rest", "sdk", "web"],
  subscribe_document_events: ["rest", "sdk", "web"],
  // Realtime REST/web transport is deliberately deferred until its public
  // replay, gap, bounded-queue, expiry, and revocation semantics are durable.
  subscribe: ["mcp"],
} as const;

export type PublicOperation = keyof typeof PUBLIC_OPERATIONS;
