import { type Context, Elysia, t } from "elysia";
import { CloudflareAdapter } from "elysia/adapter/cloudflare-worker";
import type { AmethystApplication } from "../application/operations.ts";
import { resolveHumanSession } from "../auth/human-session.ts";
import {
  addCollaboratorInputSchema,
  createBrowserInviteInputSchema,
  createDocumentInputSchema,
  createSectionInputSchema,
  documentIdInputSchema,
  exchangeBrowserInviteInputSchema,
  removeCollaboratorInputSchema,
  sectionIdInputSchema,
  tenantAgentCredentialInputSchema,
  transferOwnershipInputSchema,
  updateSectionInputSchema,
} from "../contracts/operations.ts";
import { authenticateRequest } from "../mcp/auth.ts";
import type { Env } from "../types.ts";
import { handleApiRequest } from "./router.ts";

const docParams = documentIdInputSchema;
const sectionParams = sectionIdInputSchema;
const noBody = Symbol("no-body");
const sessionCookieName = "__Host-amethyst_session";
type AppResult<K extends keyof AmethystApplication> = AmethystApplication[K] extends (
  ...args: never[]
) => infer Result
  ? Awaited<Result>
  : never;
type ApiEnvelope<T> = { data: T } | { error: { code: string; message: string; retryable: boolean } };
type ResponseSet = Pick<Context["set"], "status" | "headers">;

function cookieValue(header: string | null, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function preflightError(status: number, message: string, code = "unauthorized"): Response {
  return Response.json({ error: { code, message, retryable: false } }, { status });
}

async function preflightAuthentication(request: Request, env: Env): Promise<Response | undefined> {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return Response.json(
      {
        error: {
          code: "invalid_request",
          message: "Browser request origin is not allowed.",
          retryable: false,
        },
      },
      { status: 403 },
    );
  }
  if (request.method === "OPTIONS") return undefined;
  if (url.pathname === "/api/v1/browser/invites/exchange") return undefined;
  const token = cookieValue(request.headers.get("cookie"), sessionCookieName);
  if (token) {
    const mutation = !["GET", "HEAD", "OPTIONS"].includes(request.method);
    const session = await env.REGISTRY_DO.getByName("global").validateBrowserSession(
      token,
      env.AMETHYST_ENV,
      mutation ? (request.headers.get("x-amethyst-csrf") ?? "") : undefined,
    );
    return session.ok ? undefined : preflightError(401, "Valid browser session is required.");
  }
  const humanSession = await resolveHumanSession(request, env);
  if (humanSession.kind === "active") return undefined;
  if (humanSession.kind === "tenant-required") {
    return preflightError(403, "An active organization membership is required.", "tenant_required");
  }
  const authentication = await authenticateRequest(request, env);
  return authentication.ok ? undefined : preflightError(401, "Valid API credentials are required.");
}

async function forward(
  request: Request,
  env: Env,
  body: unknown | typeof noBody = noBody,
): Promise<Response> {
  const forwarded =
    body === noBody
      ? request
      : new Request(request, {
          body: JSON.stringify(body),
          headers: request.headers,
        });
  return (
    (await handleApiRequest(forwarded, env)) ??
    Response.json(
      {
        error: {
          code: "resource_not_found",
          message: "The requested resource was not found.",
          retryable: false,
        },
      },
      { status: 404 },
    )
  );
}

async function forwardJson<T>(
  request: Request,
  env: Env,
  set: ResponseSet,
  body: unknown | typeof noBody = noBody,
): Promise<ApiEnvelope<T>> {
  const response = await forward(request, env, body);
  set.status = response.status;
  for (const [name, value] of response.headers) set.headers[name] = value;
  return (await response.json()) as ApiEnvelope<T>;
}

/**
 * Typed REST composition root. Durable Objects remain authoritative and the
 * transport-neutral application layer remains shared with MCP. Exporting the
 * concrete app type gives first-party TypeScript consumers Eden Treaty without
 * replacing the checked-in OpenAPI contract used by other languages.
 */
export function createElysiaApi(env: Env) {
  const app = new Elysia({ adapter: CloudflareAdapter, aot: false })
    .onRequest(async ({ request }) => {
      // Authentication must precede Elysia body/path validation so protected
      // resource shape cannot be probed without a valid capability.
      return (await preflightAuthentication(request, env)) as never;
    })
    .onError(({ set }) => {
      set.status = 400;
      return {
        error: {
          code: "invalid_request" as const,
          message: "The request body must be valid JSON.",
          retryable: false as const,
        },
      };
    })
    .get("/api/v1/documents", ({ request, set }) =>
      forwardJson<AppResult<"listDocuments">>(request, env, set),
    )
    .post(
      "/api/v1/documents",
      ({ request, body, set }) => forwardJson<AppResult<"createDocument">>(request, env, set, body),
      {
        body: createDocumentInputSchema,
      },
    )
    .post(
      "/api/v1/browser/invites/exchange",
      ({ request, body, set }) =>
        forwardJson<{
          csrfToken: string;
          expiresAt: number;
          docId: string;
          role: "editor" | "viewer";
          principalId: string;
        }>(request, env, set, body),
      {
        body: exchangeBrowserInviteInputSchema,
      },
    )
    .post("/api/v1/browser/session/logout", ({ request, set }) => forwardJson<null>(request, env, set))
    .post(
      "/api/v1/tenant/agents/:agentId/api-key",
      ({ request, body, set }) =>
        forwardJson<AppResult<"mintTenantAgentCredential">>(request, env, set, body),
      {
        params: tenantAgentCredentialInputSchema.pick({ agentId: true }),
        body: tenantAgentCredentialInputSchema.omit({ agentId: true }),
      },
    )
    .put(
      "/api/v1/tenant/agents/:agentId/api-key",
      ({ request, body, set }) =>
        forwardJson<AppResult<"rotateTenantAgentCredential">>(request, env, set, body),
      {
        params: tenantAgentCredentialInputSchema.pick({ agentId: true }),
        body: tenantAgentCredentialInputSchema.omit({ agentId: true }),
      },
    )
    .delete(
      "/api/v1/tenant/agents/:agentId/api-key",
      ({ request, body, set }) =>
        forwardJson<AppResult<"revokeTenantAgentCredential">>(request, env, set, body),
      {
        params: tenantAgentCredentialInputSchema.pick({ agentId: true }),
        body: tenantAgentCredentialInputSchema.omit({ agentId: true }),
      },
    )
    .get(
      "/api/v1/documents/:docId",
      ({ request, set }) => forwardJson<AppResult<"getDocumentMetadata">>(request, env, set),
      { params: docParams },
    )
    .get(
      "/api/v1/documents/:docId/markdown",
      ({ request, set }) => forwardJson<AppResult<"getMarkdownProjection">>(request, env, set),
      { params: docParams },
    )
    .get(
      "/api/v1/documents/:docId/sections",
      ({ request, set }) => forwardJson<AppResult<"listSections">>(request, env, set),
      { params: docParams },
    )
    .post(
      "/api/v1/documents/:docId/sections",
      ({ request, body, set }) => forwardJson<AppResult<"createSection">>(request, env, set, body),
      {
        params: docParams,
        body: createSectionInputSchema.omit({ docId: true }),
      },
    )
    .get(
      "/api/v1/documents/:docId/sections/:sectionId",
      ({ request, set }) => forwardJson<AppResult<"readSection">>(request, env, set),
      {
        params: sectionParams,
      },
    )
    .put(
      "/api/v1/documents/:docId/sections/:sectionId",
      ({ request, body, set }) => forwardJson<AppResult<"updateSection">>(request, env, set, body),
      {
        params: sectionParams,
        body: updateSectionInputSchema.omit({ docId: true, sectionId: true }),
      },
    )
    .delete(
      "/api/v1/documents/:docId/sections/:sectionId",
      ({ request, set }) => forwardJson<AppResult<"deleteSection">>(request, env, set),
      {
        params: sectionParams,
      },
    )
    .post(
      "/api/v1/documents/:docId/collaborators",
      ({ request, body, set }) => forwardJson<AppResult<"addCollaborator">>(request, env, set, body),
      {
        params: docParams,
        body: addCollaboratorInputSchema.omit({ docId: true }),
      },
    )
    .delete(
      "/api/v1/documents/:docId/collaborators/:agentId",
      ({ request, set }) => forwardJson<AppResult<"removeCollaborator">>(request, env, set),
      {
        params: removeCollaboratorInputSchema,
      },
    )
    .put(
      "/api/v1/documents/:docId/ownership",
      ({ request, body, set }) => forwardJson<AppResult<"transferOwnership">>(request, env, set, body),
      {
        params: docParams,
        body: transferOwnershipInputSchema.omit({ docId: true }),
      },
    )
    .post(
      "/api/v1/documents/:docId/browser-invites",
      ({ request, body, set }) => forwardJson<AppResult<"createBrowserInvite">>(request, env, set, body),
      {
        params: docParams,
        body: createBrowserInviteInputSchema.omit({ docId: true }),
      },
    )
    .get(
      "/api/v1/documents/:docId/claims",
      ({ request, set }) => forwardJson<AppResult<"readClaims">>(request, env, set),
      { params: docParams },
    )
    .put(
      "/api/v1/documents/:docId/sections/:sectionId/claim",
      ({ request, set }) => forwardJson<AppResult<"claimSection">>(request, env, set),
      {
        params: sectionParams,
      },
    )
    .delete(
      "/api/v1/documents/:docId/sections/:sectionId/claim",
      ({ request, set }) => forwardJson<AppResult<"releaseSection">>(request, env, set),
      {
        params: sectionParams,
      },
    )
    .get(
      "/api/v1/documents/:docId/awareness",
      ({ request, set }) => forwardJson<AppResult<"getAwarenessState">>(request, env, set),
      { params: docParams },
    )
    .post(
      "/api/v1/documents/:docId/heartbeat",
      ({ request, set }) => forwardJson<AppResult<"heartbeat">>(request, env, set),
      { params: docParams },
    )
    .get(
      "/api/v1/documents/:docId/sections/:sectionId/diff",
      ({ request, set }) => forwardJson<AppResult<"getDiffSince">>(request, env, set),
      {
        params: sectionParams,
        query: t.Object({ baseVersion: t.String({ minLength: 1, maxLength: 65_536 }) }),
      },
    )
    .get(
      "/api/v1/documents/:docId/events",
      ({ request, set }) => forwardJson<AppResult<"getDocumentEvents">>(request, env, set),
      {
        params: docParams,
        query: t.Object({ afterCursor: t.Optional(t.String()) }),
      },
    )
    .get("/api/v1/documents/:docId/events/stream", ({ request }) => forward(request, env), {
      params: docParams,
      query: t.Object({ afterCursor: t.Optional(t.String()) }),
    })
    // Preserve the stable 404/405 envelope for unmatched methods and paths.
    .all("/api/v1/*", ({ request, set }) => forwardJson<never>(request, env, set));

  return app;
}

export type AmethystElysiaApp = ReturnType<typeof createElysiaApi>;

const apps = new WeakMap<object, AmethystElysiaApp>();

/** Reuse the compiled route tree for the lifetime of a Worker environment. */
export function getElysiaApi(env: Env): AmethystElysiaApp {
  const cached = apps.get(env);
  if (cached) return cached;
  const app = createElysiaApi(env);
  apps.set(env, app);
  return app;
}
