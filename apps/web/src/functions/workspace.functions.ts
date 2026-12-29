import { createServerFn } from "@tanstack/react-start";
import {
  agentLabel,
  auditReason,
  collaboratorRole,
  credentialMode,
  documentTitle,
  initialSectionTitles,
  inviteLifetime,
  portableIdentifier,
  sectionTitle,
} from "../features/workspace/input";
import { browserClient, exchangeInvite } from "../server/amethyst.server";
import { clearSession, establishSession, privateResponse, requireSession } from "../server/session.server";
import {
  activeTenantId,
  humanClient,
  humanMutationClient,
  requireWebOrigin,
} from "../server/workspace.server";
import {
  connectAgent,
  createDocumentWithSections,
  loadWorkspace,
  toWorkspaceError,
} from "../server/workspace-operations.server";

const EDITOR_INVITE_LABEL = "web-workspace-editor";
const EDITOR_INVITE_SECONDS = 60;

export const loadWorkspaceFn = createServerFn({ method: "GET" }).handler(async () => {
  privateResponse();
  return loadWorkspace({ listDocuments: async () => humanClient().listDocuments() });
});

export const createDocumentFn = createServerFn({ method: "POST" })
  .validator((data: { title: string; operationId: string; sections?: string[] }) => ({
    title: documentTitle(data.title),
    operationId: portableIdentifier(data.operationId, "Operation ID"),
    sections: initialSectionTitles(data.sections),
  }))
  .handler(async ({ data }) => {
    privateResponse();
    return createDocumentWithSections(humanMutationClient(), data);
  });

export const addSectionFn = createServerFn({ method: "POST" })
  .validator((data: { docId: string; title: string }) => ({
    docId: portableIdentifier(data.docId, "Document"),
    title: sectionTitle(data.title),
  }))
  .handler(async ({ data }) => {
    privateResponse();
    try {
      const section = await humanMutationClient().createSection(data.docId, { title: data.title });
      return { sectionId: section.sectionId, title: section.title };
    } catch (cause) {
      throw toWorkspaceError(cause);
    }
  });

export const createShareInviteFn = createServerFn({ method: "POST" })
  .validator((data: { docId: string; label: string; role: string; expiresInSeconds: number }) => ({
    docId: portableIdentifier(data.docId, "Document"),
    label: portableIdentifier(data.label, "Participant label"),
    role: collaboratorRole(data.role),
    expiresInSeconds: inviteLifetime(data.expiresInSeconds),
  }))
  .handler(async ({ data }) => {
    privateResponse();
    try {
      const invite = await humanMutationClient().createBrowserInvite(data.docId, {
        principalId: data.label,
        role: data.role,
        expiresInSeconds: data.expiresInSeconds,
      });
      return { inviteToken: invite.inviteToken, expiresAt: invite.expiresAt };
    } catch (cause) {
      throw toWorkspaceError(cause);
    }
  });

/** Trades the human session for the document-scoped browser session the editor already uses. */
export const openInEditorFn = createServerFn({ method: "POST" })
  .validator((data: { docId: string }) => ({ docId: portableIdentifier(data.docId, "Document") }))
  .handler(async ({ data }) => {
    privateResponse();
    try {
      const invite = await humanMutationClient().createBrowserInvite(data.docId, {
        principalId: EDITOR_INVITE_LABEL,
        role: "editor",
        expiresInSeconds: EDITOR_INVITE_SECONDS,
      });
      const session = await exchangeInvite(invite.inviteToken).catch((cause: unknown) => {
        // Here 401 means the invite was refused, not that the human session expired.
        throw toWorkspaceError(cause, {
          unauthorized: "The editor session could not be started. Try again in a moment.",
        });
      });
      establishSession(
        session.sessionCookie,
        session.csrfToken,
        session.principalId,
        Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)),
      );
      return { docId: session.docId };
    } catch (cause) {
      throw toWorkspaceError(cause);
    }
  });

/**
 * "Open in editor" starts a document session from the human session, so signing
 * out of the workspace has to end that session as well.
 */
export const endEditorSessionFn = createServerFn({ method: "POST" }).handler(async () => {
  privateResponse();
  requireWebOrigin();
  try {
    const session = requireSession();
    await browserClient(session.cookie, session.csrfToken).logoutBrowserSession();
  } catch {
    // No document session, or one the API has already ended. Its cookies are cleared either way.
  }
  clearSession();
  return null;
});

export const connectAgentFn = createServerFn({ method: "POST" })
  .validator(
    (data: { docId: string; agentId: string; role: string; credential: string; reason?: string }) => {
      const credential = credentialMode(data.credential);
      return {
        docId: portableIdentifier(data.docId, "Document"),
        agentId: agentLabel(data.agentId),
        role: collaboratorRole(data.role),
        credential,
        // Only key issuance is audited with a reason.
        reason: credential === "new" ? auditReason(data.reason) : "",
      };
    },
  )
  .handler(async ({ data }) => {
    privateResponse();
    return connectAgent(humanMutationClient(), data, activeTenantId);
  });
