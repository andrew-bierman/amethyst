import { createServerFn } from "@tanstack/react-start";
import { browserClient, exchangeInvite } from "../server/amethyst.server";
import { clearSession, establishSession, privateResponse, requireSession } from "../server/session.server";

const text = (value: unknown, field: string) => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
  return value;
};

export const exchangeInviteFn = createServerFn({ method: "POST" })
  .validator((data: { inviteToken: string }) => ({ inviteToken: text(data.inviteToken, "Invite token") }))
  .handler(async ({ data }) => {
    const result = await exchangeInvite(data.inviteToken);
    establishSession(
      result.sessionCookie,
      result.csrfToken,
      result.principalId,
      Math.max(0, Math.floor((result.expiresAt - Date.now()) / 1000)),
    );
    return { docId: result.docId, role: result.role, expiresAt: result.expiresAt };
  });

export const loadDocumentFn = createServerFn({ method: "GET" })
  .validator((data: { docId: string }) => ({ docId: text(data.docId, "Document") }))
  .handler(async ({ data }) => {
    privateResponse();
    const auth = requireSession();
    const api = browserClient(auth.cookie, auth.csrfToken);
    const [metadata, sections, claims, presence, projection] = await Promise.all([
      api.getDocumentMetadata(data.docId),
      api.listSections(data.docId),
      api.readClaims(data.docId),
      api.getAwarenessState(data.docId),
      api.getMarkdownProjection(data.docId),
    ]);
    return { metadata, sections, claims, presence, projection, principalId: auth.principalId };
  });

export const readSectionFn = createServerFn({ method: "GET" })
  .validator((data: { docId: string; sectionId: string }) => ({
    docId: text(data.docId, "Document"),
    sectionId: text(data.sectionId, "Section"),
  }))
  .handler(async ({ data }) => {
    privateResponse();
    const auth = requireSession();
    return browserClient(auth.cookie, auth.csrfToken).readSection(data.docId, data.sectionId);
  });

export const updateSectionFn = createServerFn({ method: "POST" })
  .validator((data: { docId: string; sectionId: string; markdown: string; baseVersion: string }) => ({
    docId: text(data.docId, "Document"),
    sectionId: text(data.sectionId, "Section"),
    markdown: data.markdown,
    baseVersion: text(data.baseVersion, "Base version"),
  }))
  .handler(async ({ data }) => {
    privateResponse();
    const auth = requireSession();
    return browserClient(auth.cookie, auth.csrfToken).updateSection(data.docId, data.sectionId, {
      markdown: data.markdown,
      baseVersion: data.baseVersion,
    });
  });

export const refreshCollaborationFn = createServerFn({ method: "GET" })
  .validator((data: { docId: string; sectionId?: string }) => ({
    docId: text(data.docId, "Document"),
    sectionId: data.sectionId,
  }))
  .handler(async ({ data }) => {
    privateResponse();
    const auth = requireSession();
    const api = browserClient(auth.cookie, auth.csrfToken);
    const [claims, presence, sections, section, projection] = await Promise.all([
      api.readClaims(data.docId),
      api.getAwarenessState(data.docId),
      api.listSections(data.docId),
      data.sectionId ? api.readSection(data.docId, data.sectionId) : undefined,
      api.getMarkdownProjection(data.docId),
    ]);
    return { claims, presence, sections, section, projection };
  });

export const setClaimFn = createServerFn({ method: "POST" })
  .validator((data: { docId: string; sectionId: string; claimed: boolean }) => data)
  .handler(async ({ data }) => {
    privateResponse();
    const auth = requireSession();
    const api = browserClient(auth.cookie, auth.csrfToken);
    return data.claimed
      ? api.claimSection(data.docId, data.sectionId)
      : api.releaseSection(data.docId, data.sectionId);
  });

export const heartbeatFn = createServerFn({ method: "POST" })
  .validator((data: { docId: string }) => data)
  .handler(async ({ data }) => {
    const auth = requireSession();
    return browserClient(auth.cookie, auth.csrfToken).heartbeat(data.docId);
  });

export const logoutFn = createServerFn({ method: "POST" }).handler(async () => {
  const auth = requireSession();
  await browserClient(auth.cookie, auth.csrfToken).logoutBrowserSession();
  clearSession();
  return null;
});
