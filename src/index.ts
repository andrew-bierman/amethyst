import { createAmethystAuth } from "./auth/better-auth.ts";
import { createAuthEmailDelivery } from "./auth/email.ts";
import { enforceInvitationResendQuota } from "./auth/invitation-quota.ts";
import { registerBetaExerciseSchema } from "./beta/telemetry.ts";
import { getElysiaApi } from "./http/elysia.ts";
import { handleApiRequest } from "./http/router.ts";
import { authenticateRequest } from "./mcp/auth.ts";
import { AmethystMcpServer } from "./mcp/server.ts";
import { REGISTRY_NAME } from "./mcp/tools/shared.ts";
import { observeRequest, REQUEST_ID_HEADER } from "./observability.ts";
import { timingSafeEqual } from "./shared/timing-safe-equal.ts";
import type { Env } from "./types.ts";

export { DocumentCoordinatorDurableObject } from "./durable-objects/document-coordinator-do.ts";
export { RegistryDurableObject } from "./durable-objects/registry-do.ts";
export { SectionDurableObject } from "./durable-objects/section-do.ts";
export { AmethystMcpServer } from "./mcp/server.ts";

const mcpHandler = AmethystMcpServer.serve("/mcp");
const OPERATOR_ID_HEADER = "x-amethyst-operator-id";
const ADMIN_SECRET_HEADER = "x-amethyst-admin-secret";
const PRINCIPAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type ConfigurationProblem = { field: string; message: string };

export function validateConfiguration(env: Partial<Env>): ConfigurationProblem[] {
  const problems: ConfigurationProblem[] = [];
  if (!env.ADMIN_SECRET?.trim()) {
    problems.push({ field: "ADMIN_SECRET", message: "Required operator secret is not configured." });
  }
  if (!env.AMETHYST_ENV || !["local", "staging", "production"].includes(env.AMETHYST_ENV)) {
    problems.push({
      field: "AMETHYST_ENV",
      message: 'Must be exactly one of "local", "staging", or "production".',
    });
  }
  for (const field of ["WRITE_ENABLED", "MINTING_ENABLED", "REALTIME_ENABLED"] as const) {
    if (!env[field] || !["true", "false"].includes(env[field])) {
      problems.push({ field, message: 'Must be exactly "true" or "false".' });
    }
  }
  for (const field of ["MAX_REQUEST_BYTES", "MAX_SECTION_BYTES", "MAX_DOCUMENT_SECTIONS"] as const) {
    const value = env[field];
    if (!value || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
      problems.push({ field, message: "Must be a positive integer." });
    }
  }
  return problems;
}

function unauthorized(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, { status: 401 });
}

/**
 * Out-of-band API-key minting (KTD9: "keys are generated out-of-band").
 * Deliberately NOT an MCP tool -- an agent needs a key before it can call
 * any MCP tool at all, so minting can't itself be gated by the same auth
 * this route exists to bootstrap. Instead it's a separate admin-only HTTP
 * route, gated by a shared secret (`env.ADMIN_SECRET`, see wrangler.jsonc /
 * types.ts). An operator calls this directly (e.g. via `curl` against a
 * `wrangler dev`/deployed Worker) to mint a new agent's key and hands the
 * raw key to that agent out-of-band -- the key is returned exactly once
 * here and is never stored or logged in plaintext afterward.
 */
function safeError(status: number, code: string, message: string, retryable = false): Response {
  return Response.json({ error: { code, message, retryable } }, { status });
}

async function handleHumanAuthRequest(
  request: Request,
  env: Env,
  maxRequestBytes: number,
): Promise<Response> {
  const betaOwnerEmails = env.AUTH_BETA_OWNER_EMAILS?.split(",")
    .map((email) => email.trim())
    .filter(Boolean);
  if (
    !env.AUTH_DB ||
    !env.BETTER_AUTH_SECRET?.trim() ||
    !env.BETTER_AUTH_URL?.trim() ||
    !env.EMAIL ||
    !env.AUTH_EMAIL_FROM?.trim() ||
    !env.AMETHYST_APP_URL?.trim() ||
    !betaOwnerEmails?.length
  ) {
    return safeError(503, "auth_unavailable", "Human authentication is not configured.");
  }

  try {
    const body = await readBoundedBody(request, maxRequestBytes);
    if (!body.ok) {
      return safeError(413, "request_too_large", "Request exceeds the configured size limit.");
    }
    const boundedRequest = new Request(request, {
      body: request.body ? body.text : undefined,
    });
    const baseURL = new URL(env.BETTER_AUTH_URL);
    if (baseURL.pathname !== "/" || baseURL.search || baseURL.hash) {
      return safeError(503, "auth_unavailable", "Human authentication is not configured.");
    }
    const emailDelivery = createAuthEmailDelivery(env.EMAIL, env.AUTH_EMAIL_FROM, env.AMETHYST_APP_URL);
    const auth = createAmethystAuth({
      database: env.AUTH_DB,
      secret: env.BETTER_AUTH_SECRET,
      baseURL: baseURL.origin,
      applicationOrigin: env.AMETHYST_APP_URL,
      betaOwnerEmails,
      ...emailDelivery,
    });
    const resendQuotaResponse = await enforceInvitationResendQuota({
      request: boundedRequest,
      database: env.AUTH_DB,
      trustedOrigin: new URL(env.AMETHYST_APP_URL).origin,
      getSession: (headers) => auth.api.getSession({ headers }),
    });
    return resendQuotaResponse ?? auth.handler(boundedRequest);
  } catch {
    return safeError(503, "auth_unavailable", "Human authentication is not configured.");
  }
}

function authorizeOperator(
  request: Request,
  env: Env,
): { ok: true; actorId: string } | { ok: false; response: Response } {
  if (!env.ADMIN_SECRET?.trim()) {
    return {
      ok: false,
      response: safeError(503, "configuration_error", "Operator administration is not configured."),
    };
  }
  const providedSecret = request.headers.get(ADMIN_SECRET_HEADER);
  if (!providedSecret || !timingSafeEqual(providedSecret, env.ADMIN_SECRET)) {
    return { ok: false, response: safeError(401, "unauthorized", "Invalid operator credentials.") };
  }
  const actorId = request.headers.get(OPERATOR_ID_HEADER)?.trim();
  if (!actorId || !PRINCIPAL_ID_PATTERN.test(actorId)) {
    return { ok: false, response: safeError(400, "invalid_operator_id", "A valid operator id is required.") };
  }
  return { ok: true, actorId };
}

type BoundedBody = { ok: true; text: string } | { ok: false };

async function readBoundedBody(request: Request, maxBytes: number): Promise<BoundedBody> {
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } finally {
    reader.releaseLock();
  }
}

async function readReason(request: Request, maxBytes: number): Promise<string | "too_large" | undefined> {
  const body = await readBoundedBody(request, maxBytes);
  if (!body.ok) return "too_large";
  try {
    const parsed = JSON.parse(body.text) as { reason?: unknown };
    const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";
    return reason.length > 0 && reason.length <= 500 ? reason : undefined;
  } catch {
    return undefined;
  }
}

async function readJson(request: Request, maxBytes: number): Promise<unknown | "too_large" | undefined> {
  const body = await readBoundedBody(request, maxBytes);
  if (!body.ok) return "too_large";
  try {
    return JSON.parse(body.text);
  } catch {
    return undefined;
  }
}

async function handleCredentialMutation(
  request: Request,
  env: Env,
  agentId: string,
  action: "mint" | "rotate" | "revoke",
): Promise<Response> {
  const authorization = authorizeOperator(request, env);
  if (!authorization.ok) return authorization.response;
  if (action !== "revoke" && env.MINTING_ENABLED !== "true") {
    return safeError(503, "service_unavailable", "Credential issuance is temporarily disabled.", true);
  }
  if (!PRINCIPAL_ID_PATTERN.test(agentId)) {
    return safeError(400, "invalid_agent_id", "Agent id is invalid.");
  }
  const reason = await readReason(request, Number(env.MAX_REQUEST_BYTES));
  if (reason === "too_large") {
    return safeError(413, "request_too_large", "Request exceeds the configured size limit.");
  }
  if (!reason) return safeError(400, "invalid_reason", "A reason of 1-500 characters is required.");

  const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
  const result =
    action === "mint"
      ? await registry.mintApiKey(agentId, authorization.actorId, reason)
      : action === "rotate"
        ? await registry.rotateApiKey(agentId, authorization.actorId, reason)
        : await registry.revokeApiKey(agentId, authorization.actorId, reason);
  if (!result.ok) {
    const status = result.code === "credential_exists" ? 409 : 404;
    return safeError(
      status,
      result.code,
      result.code === "credential_exists" ? "A live credential already exists." : "Credential not found.",
    );
  }
  return Response.json(
    { agentId, ...result },
    {
      status: action === "mint" ? 201 : 200,
      headers: action === "revoke" ? undefined : { "cache-control": "no-store", pragma: "no-cache" },
    },
  );
}

async function handleRequest(
  inputRequest: Request,
  env: Env,
  ctx: ExecutionContext,
  requestId: string,
): Promise<Response> {
  const request = inputRequest;
  const url = new URL(request.url);
  const configuration = validateConfiguration(env);

  const contentLength = Number(request.headers.get("content-length") ?? 0);
  const maxRequestBytes = Number(env.MAX_REQUEST_BYTES);
  if (configuration.length === 0 && Number.isFinite(contentLength) && contentLength > maxRequestBytes) {
    return safeError(413, "request_too_large", "Request exceeds the configured size limit.");
  }

  if (url.pathname === "/") {
    if (configuration.length > 0) {
      return Response.json({ status: "configuration_error", problems: configuration }, { status: 503 });
    }
    return Response.json({ status: "ok", environment: env.AMETHYST_ENV });
  }

  // All operational routes fail closed before authentication or Durable
  // Object access when required environment configuration is invalid.
  if (configuration.length > 0) {
    return safeError(503, "configuration_error", "Required Worker configuration is invalid.");
  }

  if (url.pathname === "/api/auth" || url.pathname.startsWith("/api/auth/")) {
    return handleHumanAuthRequest(request, env, maxRequestBytes);
  }

  const credentialMatch = /^\/admin\/agents\/([^/]+)\/api-key$/.exec(url.pathname);
  let credentialAgentId: string | undefined;
  if (credentialMatch) {
    try {
      credentialAgentId = decodeURIComponent(credentialMatch[1]!);
    } catch {
      return safeError(400, "malformed_path_encoding", "Path contains malformed percent encoding.");
    }
  }
  if (credentialAgentId !== undefined && ["POST", "PUT", "DELETE"].includes(request.method)) {
    const action = request.method === "POST" ? "mint" : request.method === "PUT" ? "rotate" : "revoke";
    return handleCredentialMutation(request, env, credentialAgentId, action);
  }

  if (url.pathname === "/admin/audit/credentials" && request.method === "GET") {
    const authorization = authorizeOperator(request, env);
    if (!authorization.ok) return authorization.response;
    const cursor = Number(url.searchParams.get("cursor") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 100);
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      return safeError(400, "invalid_pagination", "Cursor and limit are outside the supported range.");
    }
    const page = await env.REGISTRY_DO.getByName(REGISTRY_NAME).listCredentialAudit(cursor, limit);
    return Response.json(page);
  }

  if (url.pathname === "/admin/audit/browser" && request.method === "GET") {
    const authorization = authorizeOperator(request, env);
    if (!authorization.ok) return authorization.response;
    const cursor = Number(url.searchParams.get("cursor") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 100);
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      return safeError(400, "invalid_pagination", "Cursor and limit are outside the supported range.");
    }
    return Response.json(await env.REGISTRY_DO.getByName(REGISTRY_NAME).listBrowserAudit(cursor, limit));
  }

  if (url.pathname === "/admin/beta/exercises" && request.method === "POST") {
    const authorization = authorizeOperator(request, env);
    if (!authorization.ok) return authorization.response;
    const body = await readJson(request, maxRequestBytes);
    if (body === "too_large") {
      return safeError(413, "request_too_large", "Request exceeds the configured size limit.");
    }
    const input = registerBetaExerciseSchema.safeParse(body);
    if (!input.success) {
      return safeError(400, "invalid_beta_exercise", "Beta exercise registration is invalid.");
    }
    const result = await env.REGISTRY_DO.getByName(REGISTRY_NAME).registerBetaExercise(
      input.data,
      authorization.actorId,
    );
    if (!result.ok) {
      const status =
        result.code === "document_not_found" ? 404 : result.code.includes("capacity") ? 413 : 409;
      return safeError(status, result.code, "Beta exercise registration could not be completed.");
    }
    return Response.json(
      { exercise: result.exercise },
      { status: 201, headers: { "cache-control": "no-store" } },
    );
  }

  const betaExerciseMatch = /^\/admin\/beta\/exercises\/([^/]+)$/.exec(url.pathname);
  if (betaExerciseMatch && ["GET", "DELETE"].includes(request.method)) {
    const authorization = authorizeOperator(request, env);
    if (!authorization.ok) return authorization.response;
    let exerciseId: string;
    try {
      exerciseId = decodeURIComponent(betaExerciseMatch[1]!);
    } catch {
      return safeError(400, "malformed_path_encoding", "Path contains malformed percent encoding.");
    }
    const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
    if (request.method === "DELETE") {
      const body = await readJson(request, maxRequestBytes);
      if (body === "too_large") {
        return safeError(413, "request_too_large", "Request exceeds the configured size limit.");
      }
      const reason =
        body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        Object.keys(body).length === 1 &&
        "reason" in body &&
        typeof body.reason === "string"
          ? body.reason.trim()
          : "";
      if (!reason || reason.length > 500) {
        return safeError(400, "invalid_deletion_reason", "A bounded deletion reason is required.");
      }
      await registry.deleteBetaExercise(exerciseId, authorization.actorId, reason);
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }
    const exercise = await registry.getBetaExercise(exerciseId);
    if (!exercise) return safeError(404, "exercise_not_found", "Beta exercise was not found.");
    return Response.json({ exercise }, { headers: { "cache-control": "no-store", pragma: "no-cache" } });
  }

  if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
    const headers = new Headers(request.headers);
    headers.set(REQUEST_ID_HEADER, requestId);
    const restRequest = new Request(request, { headers });
    if (request.method === "OPTIONS") return (await handleApiRequest(restRequest, env))!;
    // A WebSocket upgrade response uses status 101, which the Elysia web
    // response mapper intentionally does not reconstruct. Keep the upgrade
    // transport on the same authenticated application adapter directly.
    if (/^\/api\/v1\/documents\/[^/]+\/events\/stream$/.test(url.pathname)) {
      return (await handleApiRequest(restRequest, env))!;
    }
    return getElysiaApi(env).handle(restRequest);
  }

  if (url.pathname === "/mcp") {
    const body = await readBoundedBody(request.clone(), maxRequestBytes);
    if (!body.ok) {
      return safeError(413, "request_too_large", "Request exceeds the configured size limit.");
    }
    const auth = await authenticateRequest(request, env);
    if (!auth.ok) return unauthorized(auth.message);

    // Threads the resolved identity onto this MCP session's Durable
    // Object via `ctx.props` -- the exact mechanism `McpAgent.serve()`
    // itself reads internally (`getAgentByName(namespace, name, { props:
    // ctx.props, ... })`) and the same one `OAuthProvider` relies on for
    // its own auth model. Every tool handler in `AmethystMcpServer` reads
    // `this.props.callerAgentId` -- never a raw key. `ExecutionContext`
    // doesn't declare `.props` in its ambient type, hence the cast.
    (ctx as ExecutionContext & { props?: Record<string, unknown> }).props = {
      callerAgentId: auth.callerAgentId,
      tenantId: auth.tenantId,
    };

    return mcpHandler.fetch(request, env, ctx);
  }

  return new Response("Not found", { status: 404 });
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return observeRequest(request, env, (requestId) => handleRequest(request, env, ctx, requestId));
  },
} satisfies ExportedHandler<Env>;
