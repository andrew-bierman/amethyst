import { ApplicationError } from "../application/errors.ts";
import { AmethystApplication, apiKeyCaller } from "../application/operations.ts";
import { resolveHumanSession } from "../auth/human-session.ts";
import type { CallerContext } from "../contracts/operations.ts";
import { exchangeBrowserInviteInputSchema } from "../contracts/operations.ts";
import { authenticateRequest } from "../mcp/auth.ts";
import { REQUEST_ID_HEADER } from "../observability.ts";
import type { Env } from "../types.ts";

type RouteResult = { status?: number; value?: unknown; headers?: HeadersInit };
type ApiErrorBody = { error: { code: string; message: string; retryable: boolean } };

class MethodNotAllowedError extends Error {
  constructor(readonly allowed: string[]) {
    super("The request method is not supported for this resource.");
  }
}

const API_PREFIX = "/api/v1";
const SESSION_COOKIE = "__Host-amethyst_session";

const ERROR_STATUS: Record<ApplicationError["category"], number> = {
  invalid_request: 400,
  forbidden: 403,
  resource_not_found: 404,
  stale_version: 409,
  conflict: 409,
  limit_exceeded: 413,
  service_unavailable: 503,
  internal: 500,
};

function jsonSuccess(value: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json({ data: value ?? null }, { status, headers });
}

function jsonError(status: number, code: string, message: string, retryable = false): Response {
  return Response.json({ error: { code, message, retryable } } satisfies ApiErrorBody, { status });
}

async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ApplicationError("limit_exceeded", "The request exceeds the configured size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (cause) {
    throw new ApplicationError("invalid_request", "The request body must be valid JSON.", false, cause);
  }
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (cause) {
    throw new ApplicationError("invalid_request", "The request path is malformed.", false, cause);
  }
}

/** Versioned REST adapter. Domain behavior remains in AmethystApplication. */
export async function handleApiRequest(request: Request, env: Env): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) return undefined;

  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return jsonError(403, "invalid_request", "Browser request origin is not allowed.");
  }
  if (request.method === "OPTIONS") {
    if (!origin) return jsonError(400, "invalid_request", "Browser request origin is required.");
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": url.origin,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
        "access-control-allow-headers": "content-type, x-amethyst-csrf",
        vary: "Origin",
      },
    });
  }

  if (url.pathname === `${API_PREFIX}/browser/invites/exchange` && request.method === "POST") {
    return exchangeInvite(request, url, env);
  }
  const cookieToken = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  const requestId = request.headers.get(REQUEST_ID_HEADER) ?? undefined;
  let caller: CallerContext;
  if (cookieToken) {
    const mutation = !["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (mutation && origin !== url.origin) {
      return jsonError(403, "invalid_request", "Browser request origin is not allowed.");
    }
    const session = await env.REGISTRY_DO.getByName("global").validateBrowserSession(
      cookieToken,
      env.AMETHYST_ENV,
      mutation ? (request.headers.get("x-amethyst-csrf") ?? "") : undefined,
    );
    if (!session.ok) return jsonError(401, "unauthorized", "Valid browser session is required.");
    caller = {
      tenantId: session.tenantId,
      principalId: session.principalId,
      authentication: "browser-session",
      sessionId: session.sessionId,
      documentScope: session.docId,
      requestId,
      surface: "web",
    };
    if (url.pathname === `${API_PREFIX}/browser/session/logout` && request.method === "POST") {
      await env.REGISTRY_DO.getByName("global").revokeBrowserSession(cookieToken, env.AMETHYST_ENV);
      return new Response(JSON.stringify({ data: null }), {
        headers: {
          "content-type": "application/json",
          "set-cookie": clearSessionCookie(),
          "cache-control": "no-store",
          pragma: "no-cache",
        },
      });
    }
  } else {
    const humanSession = await resolveHumanSession(request, env);
    if (humanSession.kind === "tenant-required") {
      return jsonError(403, "tenant_required", "An active organization membership is required.");
    }
    if (humanSession.kind === "active") {
      caller = { ...humanSession.caller, requestId, surface: "web" };
    } else {
      const auth = await authenticateRequest(request, env);
      if (!auth.ok) return jsonError(401, "unauthorized", "Valid API credentials are required.");
      caller = apiKeyCaller(
        auth.callerAgentId,
        auth.tenantId,
        requestId,
        request.headers.get("x-amethyst-client") === "sdk" ? "sdk" : "rest",
      );
    }
  }
  const app = new AmethystApplication(env);

  try {
    if (caller.authentication === "browser-session") {
      const requestedDocId = documentIdFromPath(url.pathname.slice(API_PREFIX.length));
      const scopedListing = request.method === "GET" && url.pathname === `${API_PREFIX}/documents`;
      if (!requestedDocId && !scopedListing) {
        throw new ApplicationError("resource_not_found", "The requested resource was not found.");
      }
      if (requestedDocId && requestedDocId !== caller.documentScope) {
        throw new ApplicationError("resource_not_found", "The requested resource was not found.");
      }
    }
    const realtimeMatch = /^\/api\/v1\/documents\/([^/]+)\/events\/stream$/.exec(url.pathname);
    if (realtimeMatch && request.method === "GET") {
      if (env.REALTIME_ENABLED !== "true") {
        return jsonError(503, "service_unavailable", "Realtime connections are temporarily disabled.", true);
      }
      const docId = decodeSegment(realtimeMatch[1]!);
      if (!(await env.REGISTRY_DO.getByName("global").hasDocument(docId))) {
        throw new ApplicationError("resource_not_found", "The requested resource was not found.");
      }
      if (!(await env.REGISTRY_DO.getByName("global").hasCollaboratorProjection(docId, caller.principalId))) {
        throw new ApplicationError("resource_not_found", "The requested resource was not found.");
      }
      const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
      await coordinator.assertCollaborator(caller.principalId);
      const afterCursor = url.searchParams.get("afterCursor") ?? "0";
      const upgraded = await coordinator.fetch(
        new Request(`https://coordinator/events?afterCursor=${encodeURIComponent(afterCursor)}`, {
          headers: { upgrade: "websocket", "x-amethyst-principal-id": caller.principalId },
        }),
      );
      return new Response(null, {
        status: 101,
        webSocket: upgraded.webSocket,
      });
    }
    const result = await dispatch(request, url, app, caller, Number(env.MAX_REQUEST_BYTES), env);
    return jsonSuccess(result.value, result.status, result.headers);
  } catch (error) {
    if (error instanceof MethodNotAllowedError) {
      return new Response(
        JSON.stringify({ error: { code: "method_not_allowed", message: error.message, retryable: false } }),
        {
          status: 405,
          headers: { "content-type": "application/json", allow: error.allowed.join(", ") },
        },
      );
    }
    if (error instanceof ApplicationError) {
      return jsonError(ERROR_STATUS[error.category], error.category, error.message, error.retryable);
    }
    return jsonError(500, "internal", "The operation could not be completed.", true);
  }
}

async function dispatch(
  request: Request,
  url: URL,
  app: AmethystApplication,
  caller: CallerContext,
  maxBytes: number,
  env: Env,
): Promise<RouteResult> {
  const path = url.pathname.slice(API_PREFIX.length);
  const tenantCredentialMatch = /^\/tenant\/agents\/([^/]+)\/api-key$/.exec(path);
  if (tenantCredentialMatch) {
    const input = {
      agentId: decodeSegment(tenantCredentialMatch[1]!),
      ...(await objectBody(request, maxBytes)),
    };
    if (request.method === "POST") {
      return {
        status: 201,
        value: await app.mintTenantAgentCredential(input, caller),
        headers: { "cache-control": "no-store", pragma: "no-cache" },
      };
    }
    if (request.method === "PUT") {
      return {
        value: await app.rotateTenantAgentCredential(input, caller),
        headers: { "cache-control": "no-store", pragma: "no-cache" },
      };
    }
    if (request.method === "DELETE") return { value: await app.revokeTenantAgentCredential(input, caller) };
  }
  if (path === "/documents" && request.method === "GET") return { value: await app.listDocuments(caller) };
  if (path === "/documents" && request.method === "POST") {
    return { status: 201, value: await app.createDocument(await readJson(request, maxBytes), caller) };
  }

  const markdownMatch = /^\/documents\/([^/]+)\/markdown$/.exec(path);
  if (markdownMatch && request.method === "GET") {
    return { value: await app.getMarkdownProjection({ docId: decodeSegment(markdownMatch[1]!) }, caller) };
  }
  const sectionsMatch = /^\/documents\/([^/]+)\/sections$/.exec(path);
  if (sectionsMatch) {
    const docId = decodeSegment(sectionsMatch[1]!);
    if (request.method === "GET") return { value: await app.listSections({ docId }, caller) };
    if (request.method === "POST") {
      return {
        status: 201,
        value: await app.createSection({ docId, ...(await objectBody(request, maxBytes)) }, caller),
      };
    }
  }
  const sectionMatch = /^\/documents\/([^/]+)\/sections\/([^/]+)$/.exec(path);
  if (sectionMatch) {
    const ids = { docId: decodeSegment(sectionMatch[1]!), sectionId: decodeSegment(sectionMatch[2]!) };
    if (request.method === "GET") return { value: await app.readSection(ids, caller) };
    if (request.method === "PUT") {
      return { value: await app.updateSection({ ...ids, ...(await objectBody(request, maxBytes)) }, caller) };
    }
    if (request.method === "DELETE") return { value: await app.deleteSection(ids, caller) };
  }
  const collaboratorsMatch = /^\/documents\/([^/]+)\/collaborators$/.exec(path);
  if (collaboratorsMatch && request.method === "POST") {
    const docId = decodeSegment(collaboratorsMatch[1]!);
    return {
      status: 201,
      value: await app.addCollaborator({ docId, ...(await objectBody(request, maxBytes)) }, caller),
    };
  }
  const invitesMatch = /^\/documents\/([^/]+)\/browser-invites$/.exec(path);
  if (invitesMatch && request.method === "POST") {
    return {
      status: 201,
      headers: { "cache-control": "no-store", pragma: "no-cache" },
      value: await app.createBrowserInvite(
        { docId: decodeSegment(invitesMatch[1]!), ...(await objectBody(request, maxBytes)) },
        caller,
      ),
    };
  }
  const collaboratorMatch = /^\/documents\/([^/]+)\/collaborators\/([^/]+)$/.exec(path);
  if (collaboratorMatch && request.method === "DELETE") {
    return {
      value: await app.removeCollaborator(
        { docId: decodeSegment(collaboratorMatch[1]!), agentId: decodeSegment(collaboratorMatch[2]!) },
        caller,
      ),
    };
  }
  const ownershipMatch = /^\/documents\/([^/]+)\/ownership$/.exec(path);
  if (ownershipMatch && request.method === "PUT") {
    return {
      value: await app.transferOwnership(
        { docId: decodeSegment(ownershipMatch[1]!), ...(await objectBody(request, maxBytes)) },
        caller,
      ),
    };
  }
  const claimsMatch = /^\/documents\/([^/]+)\/claims$/.exec(path);
  if (claimsMatch && request.method === "GET") {
    return { value: await app.readClaims({ docId: decodeSegment(claimsMatch[1]!) }, caller) };
  }
  const claimMatch = /^\/documents\/([^/]+)\/sections\/([^/]+)\/claim$/.exec(path);
  if (claimMatch) {
    const ids = { docId: decodeSegment(claimMatch[1]!), sectionId: decodeSegment(claimMatch[2]!) };
    if (request.method === "PUT") return { value: await app.claimSection(ids, caller) };
    if (request.method === "DELETE") return { value: await app.releaseSection(ids, caller) };
  }
  const awarenessMatch = /^\/documents\/([^/]+)\/awareness$/.exec(path);
  if (awarenessMatch && request.method === "GET") {
    return { value: await app.getAwarenessState({ docId: decodeSegment(awarenessMatch[1]!) }, caller) };
  }
  const heartbeatMatch = /^\/documents\/([^/]+)\/heartbeat$/.exec(path);
  if (heartbeatMatch && request.method === "POST") {
    return { value: await app.heartbeat({ docId: decodeSegment(heartbeatMatch[1]!) }, caller) };
  }
  const diffMatch = /^\/documents\/([^/]+)\/sections\/([^/]+)\/diff$/.exec(path);
  if (diffMatch && request.method === "GET") {
    return {
      value: await app.getDiffSince(
        {
          docId: decodeSegment(diffMatch[1]!),
          sectionId: decodeSegment(diffMatch[2]!),
          baseVersion: url.searchParams.get("baseVersion"),
        },
        caller,
      ),
    };
  }
  const eventsMatch = /^\/documents\/([^/]+)\/events$/.exec(path);
  if (eventsMatch && request.method === "GET") {
    if (env.REALTIME_ENABLED !== "true") {
      throw new ApplicationError(
        "service_unavailable",
        "Realtime connections are temporarily disabled.",
        true,
      );
    }
    const afterCursor = Number(url.searchParams.get("afterCursor") ?? 0);
    return {
      value: await app.getDocumentEvents({ docId: decodeSegment(eventsMatch[1]!), afterCursor }, caller),
      headers: { "cache-control": "no-store" },
    };
  }
  const documentMatch = /^\/documents\/([^/]+)$/.exec(path);
  if (documentMatch && request.method === "GET") {
    return { value: await app.getDocumentMetadata({ docId: decodeSegment(documentMatch[1]!) }, caller) };
  }
  const allowed = allowedMethods(path);
  if (allowed) throw new MethodNotAllowedError(allowed);
  throw new ApplicationError("resource_not_found", "The requested resource was not found.");
}

function allowedMethods(path: string): string[] | undefined {
  const routes: Array<[RegExp, string[]]> = [
    [/^\/documents$/, ["GET", "POST"]],
    [/^\/tenant\/agents\/[^/]+\/api-key$/, ["POST", "PUT", "DELETE"]],
    [/^\/documents\/[^/]+$/, ["GET"]],
    [/^\/documents\/[^/]+\/markdown$/, ["GET"]],
    [/^\/documents\/[^/]+\/sections$/, ["GET", "POST"]],
    [/^\/documents\/[^/]+\/sections\/[^/]+$/, ["GET", "PUT", "DELETE"]],
    [/^\/documents\/[^/]+\/collaborators$/, ["POST"]],
    [/^\/documents\/[^/]+\/browser-invites$/, ["POST"]],
    [/^\/documents\/[^/]+\/collaborators\/[^/]+$/, ["DELETE"]],
    [/^\/documents\/[^/]+\/ownership$/, ["PUT"]],
    [/^\/documents\/[^/]+\/claims$/, ["GET"]],
    [/^\/documents\/[^/]+\/sections\/[^/]+\/claim$/, ["PUT", "DELETE"]],
    [/^\/documents\/[^/]+\/awareness$/, ["GET"]],
    [/^\/documents\/[^/]+\/heartbeat$/, ["POST"]],
    [/^\/documents\/[^/]+\/sections\/[^/]+\/diff$/, ["GET"]],
    [/^\/documents\/[^/]+\/events$/, ["GET"]],
  ];
  return routes.find(([pattern]) => pattern.test(path))?.[1];
}

async function exchangeInvite(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.headers.get("origin") !== url.origin) {
    return jsonError(403, "invalid_request", "Browser request origin is not allowed.");
  }
  try {
    if (env.WRITE_ENABLED !== "true") {
      return jsonError(503, "service_unavailable", "Document writes are temporarily disabled.", true);
    }
    const parsed = exchangeBrowserInviteInputSchema.safeParse(
      await readJson(request, Number(env.MAX_REQUEST_BYTES)),
    );
    if (!parsed.success) return jsonError(400, "invalid_request", "The invite exchange request is invalid.");
    const body = parsed.data;
    const result = await env.REGISTRY_DO.getByName("global").exchangeBrowserInvite(
      body.inviteToken,
      env.AMETHYST_ENV,
      Date.now() + 60 * 60 * 1000,
    );
    if (!result.ok) {
      if (result.code === "retryable_exchange") {
        return jsonError(503, "internal", "Invite exchange could not be completed; retry.", true);
      }
      return jsonError(401, "unauthorized", "Invite is invalid or expired.");
    }
    return new Response(
      JSON.stringify({
        data: {
          csrfToken: result.csrfToken,
          expiresAt: result.expiresAt,
          docId: result.docId,
          role: result.role,
          principalId: result.principalId,
        },
      }),
      {
        status: 201,
        headers: {
          "content-type": "application/json",
          "set-cookie": sessionCookie(result.sessionCookie, 3600),
          "cache-control": "no-store",
          pragma: "no-cache",
        },
      },
    );
  } catch (error) {
    if (error instanceof ApplicationError) {
      return jsonError(ERROR_STATUS[error.category], error.category, error.message, error.retryable);
    }
    return jsonError(500, "internal", "The operation could not be completed.", true);
  }
}

function documentIdFromPath(path: string): string | undefined {
  const match = /^\/documents\/([^/]+)/.exec(path);
  return match ? decodeSegment(match[1]!) : undefined;
}

function readCookie(header: string | null, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function sessionCookie(token: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

function clearSessionCookie(): string {
  return sessionCookie("", 0);
}

async function objectBody(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const body = await readJson(request, maxBytes);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApplicationError("invalid_request", "The request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}
