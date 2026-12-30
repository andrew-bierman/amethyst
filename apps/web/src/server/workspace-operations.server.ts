import type { AmethystClient } from "@amethyst/sdk";
import type { CollaboratorRole, CredentialMode } from "../features/workspace/input";

/** The human-session API surface used by the workspace, narrowed so tests can supply a fake. */
export type WorkspaceApi = Pick<
  AmethystClient,
  | "addCollaborator"
  | "createDocument"
  | "createSection"
  | "listDocuments"
  | "listSections"
  | "mintTenantAgentCredential"
  | "revokeTenantAgentCredential"
>;

/** Carries only messages that are safe to show; upstream details never reach the browser. */
export class WorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

const SAFE_MESSAGES: Readonly<Record<string, string>> = {
  unauthorized: "Your session has expired. Sign in again to continue.",
  tenant_required: "Choose an active organization before using the workspace.",
  forbidden: "You do not have permission to do that.",
  invalid_request: "Check the supplied details and try again.",
  resource_not_found: "That document was not found, or you are not its owner.",
  conflict: "The request conflicts with the current state. Reload the page and try again.",
  limit_exceeded: "A workspace limit has been reached. Remove or wait out existing items, then try again.",
  service_unavailable: "This action is temporarily disabled. Try again later.",
};

export function toWorkspaceError(
  cause: unknown,
  overrides: Readonly<Record<string, string>> = {},
): WorkspaceError {
  if (cause instanceof WorkspaceError) return cause;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : "internal";
  const message = overrides[code] ?? SAFE_MESSAGES[code];
  return message
    ? new WorkspaceError(code, message)
    : new WorkspaceError("internal", "The workspace request could not be completed. Try again.");
}

const LEGACY_TENANT_ID = "legacy";

/**
 * Tenant agent keys authenticate as an opaque principal derived from the
 * organization and the external label, while document membership stores that
 * principal verbatim. Granting the bare label would leave a working key with no
 * document access. Must match `tenantPrincipalId` in `src/auth/tenant.ts`; the
 * web tests compare the two.
 */
export async function agentPrincipalId(tenantId: string, agentId: string): Promise<string> {
  if (tenantId === LEGACY_TENANT_ID) return agentId;
  const material = new TextEncoder().encode(`${tenantId.length}:${tenantId}${agentId.length}:${agentId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
  const encoded = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `prn_${encoded}`;
}

export type WorkspaceLoad =
  | { status: "ready"; documents: Array<{ docId: string; title: string }> }
  | { status: "signed-out" }
  | { status: "tenant-required" }
  | { status: "unavailable"; message: string };

export async function loadWorkspace(api: Pick<WorkspaceApi, "listDocuments">): Promise<WorkspaceLoad> {
  try {
    const documents = await api.listDocuments();
    return { status: "ready", documents: documents.map(({ docId, title }) => ({ docId, title })) };
  } catch (cause) {
    const error = toWorkspaceError(cause);
    if (error.code === "unauthorized") return { status: "signed-out" };
    if (error.code === "tenant_required") return { status: "tenant-required" };
    return { status: "unavailable", message: error.message };
  }
}

export interface CreatedWorkspaceDocument {
  docId: string;
  title: string;
  /** Requested sections that do not exist yet; the document itself was created. */
  missingSections: string[];
}

export async function createDocumentWithSections(
  api: Pick<WorkspaceApi, "createDocument" | "createSection" | "listSections">,
  input: { title: string; operationId: string; sections: string[] },
): Promise<CreatedWorkspaceDocument> {
  let created: { docId: string; title: string };
  try {
    created = await api.createDocument({ title: input.title, operationId: input.operationId });
  } catch (cause) {
    throw toWorkspaceError(cause);
  }

  let missingSections = [...input.sections];
  if (missingSections.length > 0) {
    try {
      // Section creation is not idempotent, so a replayed create must skip
      // whatever the interrupted attempt already added.
      const existing = new Set((await api.listSections(created.docId)).map((section) => section.title));
      missingSections = missingSections.filter((title) => !existing.has(title));
      for (const title of [...missingSections]) {
        await api.createSection(created.docId, { title });
        missingSections = missingSections.filter((candidate) => candidate !== title);
      }
    } catch {
      // The document exists, so report a partial result instead of a failure
      // that invites the user to create it again.
    }
  }
  return { docId: created.docId, title: created.title, missingSections };
}

export interface ConnectAgentInput {
  docId: string;
  agentId: string;
  role: CollaboratorRole;
  credential: CredentialMode;
  reason: string;
}

export interface ConnectedAgent {
  agentId: string;
  tenantId: string;
  role: CollaboratorRole;
  /** Raw key, returned once. Null when the agent keeps the key it already has. */
  apiKey: string | null;
}

const MINT_MESSAGES = {
  conflict:
    "This agent already has a live key. Choose “It already has a key” to give it access to this document.",
  forbidden: "Only organization owners and administrators can issue agent keys.",
} as const;

/**
 * Issues a key and grants it one document. If the grant fails the new key is
 * revoked, because the raw value would otherwise be lost while still live.
 */
export async function connectAgent(
  api: Pick<WorkspaceApi, "addCollaborator" | "mintTenantAgentCredential" | "revokeTenantAgentCredential">,
  input: ConnectAgentInput,
  activeTenantId: () => Promise<string>,
): Promise<ConnectedAgent> {
  const { docId, agentId, role } = input;
  const grant = async (tenantId: string) =>
    api.addCollaborator(docId, { agentId: await agentPrincipalId(tenantId, agentId), role });

  if (input.credential === "existing") {
    try {
      const tenantId = await activeTenantId();
      await grant(tenantId);
      return { agentId, tenantId, role, apiKey: null };
    } catch (cause) {
      throw toWorkspaceError(cause);
    }
  }

  let credential: Awaited<ReturnType<WorkspaceApi["mintTenantAgentCredential"]>>;
  try {
    credential = await api.mintTenantAgentCredential(agentId, { reason: input.reason });
  } catch (cause) {
    throw toWorkspaceError(cause, MINT_MESSAGES);
  }
  try {
    if (!credential.apiKey) throw new WorkspaceError("internal", "The API did not return an agent key.");
    await grant(credential.tenantId);
    return { agentId, tenantId: credential.tenantId, role, apiKey: credential.apiKey };
  } catch (cause) {
    try {
      await api.revokeTenantAgentCredential(agentId, {
        reason: "Rolled back: the document grant for this new key failed.",
      });
    } catch {
      throw new WorkspaceError(
        "rollback_failed",
        "The agent could not be added, and its unused key could not be revoked. Revoke it through the API before trying again.",
      );
    }
    throw toWorkspaceError(cause);
  }
}
