import type { components } from "./generated/schema.js";
import { SUCCESS_VALIDATORS, type SuccessOperation } from "./validation.js";

type Schema<Name extends keyof components["schemas"]> = components["schemas"][Name];
type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";
export type AmethystClientOptions = {
  /** Worker origin, for example https://amethyst.example. Do not include /api/v1. */
  origin: string;
  agentId?: string;
  apiKey?: string;
  /** Organization that owns this agent credential. Omit only for legacy beta keys. */
  tenantId?: string;
  /** Server-side browser session forwarding. Never pass this object to client-side code. */
  browserSession?: { cookie: string; csrfToken: string };
  /** Server-side Better Auth session forwarding for tenant administration. */
  humanSession?: { cookie: string };
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
};

export class AmethystApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: Schema<"ErrorCode"> | "invalid_response",
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AmethystApiError";
  }
}

/** Thin REST client whose public types are generated from openapi.v1.json. */
export class AmethystClient {
  readonly #fetch: typeof globalThis.fetch;
  readonly #origin: string;
  constructor(private readonly options: AmethystClientOptions) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    const origin = new URL(options.origin);
    if (origin.pathname !== "/" || origin.search || origin.hash) {
      throw new TypeError("AmethystClient origin must not include a path, query, or fragment.");
    }
    if (origin.protocol !== "https:" && !(origin.protocol === "http:" && isLoopback(origin.hostname))) {
      throw new TypeError("AmethystClient requires HTTPS except for loopback local development.");
    }
    this.#origin = origin.origin;
    const apiKeyAuth = Boolean(options.agentId && options.apiKey);
    if ([apiKeyAuth, Boolean(options.browserSession), Boolean(options.humanSession)].filter(Boolean).length !== 1) {
      throw new TypeError("AmethystClient requires exactly one authentication method.");
    }
  }

  listDocuments() { return this.#request<Schema<"DocumentList">>("listDocuments", "GET", "/documents"); }
  createDocument(body: Schema<"CreateDocumentRequest">) { return this.#request<Schema<"CreatedDocument">>("createDocument", "POST", "/documents", body); }
  getDocumentMetadata(docId: string) { return this.#request<Schema<"DocumentMetadata">>("getDocumentMetadata", "GET", `/documents/${encodeURIComponent(docId)}`); }
  getMarkdownProjection(docId: string) { return this.#request<Schema<"MarkdownProjection">>("getMarkdownProjection", "GET", `/documents/${encodeURIComponent(docId)}/markdown`); }
  getDocumentEvents(docId: string, afterCursor: number) { return this.#request<Schema<"DocumentEventBatch">>("getDocumentEvents", "GET", `/documents/${encodeURIComponent(docId)}/events?afterCursor=${encodeURIComponent(String(afterCursor))}`); }
  async *subscribeDocumentEvents(
    docId: string,
    options: {
      afterCursor?: number;
      signal?: AbortSignal;
      pollIntervalMs?: number;
      onGap?: (gap: Schema<"DocumentEventGap">) => Promise<number> | number;
    } = {},
  ): AsyncGenerator<Schema<"DocumentEvent">, void, void> {
    let cursor = options.afterCursor ?? 0;
    while (!options.signal?.aborted) {
      const batch = await this.getDocumentEvents(docId, cursor);
      if (batch.status === "gap") {
        if (!options.onGap) throw new AmethystRealtimeGapError(batch);
        cursor = await options.onGap(batch);
      } else {
        for (const event of batch.events) yield event;
        cursor = batch.nextCursor;
      }
      await delay(options.pollIntervalMs ?? 250, options.signal);
    }
  }
  listSections(docId: string) { return this.#request<Schema<"SectionList">>("listSections", "GET", `/documents/${encodeURIComponent(docId)}/sections`); }
  createSection(docId: string, body: Schema<"CreateSectionRequest">) { return this.#request<Schema<"CreatedSection">>("createSection", "POST", `/documents/${encodeURIComponent(docId)}/sections`, body); }
  readSection(docId: string, sectionId: string) { return this.#request<Schema<"SectionSnapshot">>("readSection", "GET", this.#section(docId, sectionId)); }
  updateSection(docId: string, sectionId: string, body: Schema<"UpdateSectionRequest">) { return this.#request<Schema<"SectionUpdateResult">>("updateSection", "PUT", this.#section(docId, sectionId), body); }
  deleteSection(docId: string, sectionId: string) { return this.#request<null>("deleteSection", "DELETE", this.#section(docId, sectionId)); }
  addCollaborator(docId: string, body: Schema<"AddCollaboratorRequest">) { return this.#request<null>("addCollaborator", "POST", `/documents/${encodeURIComponent(docId)}/collaborators`, body); }
  createBrowserInvite(docId: string, body: Schema<"CreateBrowserInviteRequest">) { return this.#request<Schema<"BrowserInvite">>("createBrowserInvite", "POST", `/documents/${encodeURIComponent(docId)}/browser-invites`, body); }
  removeCollaborator(docId: string, agentId: string) { return this.#request<null>("removeCollaborator", "DELETE", `/documents/${encodeURIComponent(docId)}/collaborators/${encodeURIComponent(agentId)}`); }
  transferOwnership(docId: string, body: Schema<"TransferOwnershipRequest">) { return this.#request<null>("transferOwnership", "PUT", `/documents/${encodeURIComponent(docId)}/ownership`, body); }
  readClaims(docId: string) { return this.#request<Schema<"ClaimList">>("readClaims", "GET", `/documents/${encodeURIComponent(docId)}/claims`); }
  claimSection(docId: string, sectionId: string) { return this.#request<null>("claimSection", "PUT", `${this.#section(docId, sectionId)}/claim`); }
  releaseSection(docId: string, sectionId: string) { return this.#request<null>("releaseSection", "DELETE", `${this.#section(docId, sectionId)}/claim`); }

  /**
   * Claims a section, reads its current snapshot, runs `callback`, and
   * releases the claim afterwards — even when the callback throws. The
   * callback's error takes precedence over a release failure; a release
   * failure surfaces only when the callback succeeded. If the claim or the
   * initial read fails, the callback does not run and no release is sent.
   */
  async withSectionClaim<T>(
    docId: string,
    sectionId: string,
    callback: (snapshot: Schema<"SectionSnapshot">) => Promise<T> | T,
  ): Promise<T> {
    await this.claimSection(docId, sectionId);
    let result: T | undefined;
    let callbackError: unknown;
    let hasCallbackError = false;
    try {
      result = await callback(await this.readSection(docId, sectionId));
    } catch (cause) {
      hasCallbackError = true;
      callbackError = cause;
    }
    try {
      await this.releaseSection(docId, sectionId);
    } catch (cause) {
      if (!hasCallbackError) throw cause;
    }
    if (hasCallbackError) throw callbackError;
    return result as T;
  }

  /**
   * Reads a section and updates it, reconciling conflicts by re-reading and
   * retrying against the fresh `baseVersion` up to `maxAttempts` update
   * attempts (default 3). A string `markdown` is submitted unchanged on
   * every attempt; a function receives each fresh snapshot so the edit can
   * be rebuilt against current content. Returns the final result, which is
   * a `conflict` only when every attempt conflicted.
   */
  async updateSectionWithReconcile(
    docId: string,
    sectionId: string,
    markdown: string | ((snapshot: Schema<"SectionSnapshot">) => string),
    options: { maxAttempts?: number } = {},
  ): Promise<Schema<"SectionUpdateResult">> {
    const maxAttempts = options.maxAttempts ?? 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError("updateSectionWithReconcile maxAttempts must be a positive integer.");
    }
    let lastConflict: Schema<"SectionUpdateResult"> | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snapshot = await this.readSection(docId, sectionId);
      const nextMarkdown = typeof markdown === "function" ? markdown(snapshot) : markdown;
      const result = await this.updateSection(docId, sectionId, {
        markdown: nextMarkdown,
        baseVersion: snapshot.baseVersion,
      });
      if (result.status === "applied") return result;
      lastConflict = result;
    }
    return lastConflict as Schema<"SectionUpdateResult">;
  }
  getAwarenessState(docId: string) { return this.#request<Schema<"PresenceList">>("getAwarenessState", "GET", `/documents/${encodeURIComponent(docId)}/awareness`); }
  heartbeat(docId: string) { return this.#request<null>("heartbeat", "POST", `/documents/${encodeURIComponent(docId)}/heartbeat`); }
  getDiffSince(docId: string, sectionId: string, baseVersion: string) { return this.#request<Schema<"MarkdownDiff">>("getDiffSince", "GET", `${this.#section(docId, sectionId)}/diff?baseVersion=${encodeURIComponent(baseVersion)}`); }
  logoutBrowserSession() { return this.#request<null>("logoutBrowserSession", "POST", "/browser/session/logout"); }
  mintTenantAgentCredential(agentId: string, body: Schema<"TenantAgentCredentialRequest">) { return this.#request<Schema<"TenantAgentCredential">>("mintTenantAgentCredential", "POST", `/tenant/agents/${encodeURIComponent(agentId)}/api-key`, body); }
  rotateTenantAgentCredential(agentId: string, body: Schema<"TenantAgentCredentialRequest">) { return this.#request<Schema<"TenantAgentCredential">>("rotateTenantAgentCredential", "PUT", `/tenant/agents/${encodeURIComponent(agentId)}/api-key`, body); }
  revokeTenantAgentCredential(agentId: string, body: Schema<"TenantAgentCredentialRequest">) { return this.#request<Schema<"TenantAgentCredential">>("revokeTenantAgentCredential", "DELETE", `/tenant/agents/${encodeURIComponent(agentId)}/api-key`, body); }

  /** Opens the public metadata-only realtime stream. The returned response owns the WebSocket. */
  openDocumentEventStream(docId: string, afterCursor = 0): Promise<Response> {
    if (!this.options.browserSession) throw new TypeError("Realtime browser streams require browser-session authentication.");
    return this.#fetch(
      `${this.#origin}/api/v1/documents/${encodeURIComponent(docId)}/events/stream?afterCursor=${encodeURIComponent(String(afterCursor))}`,
      { headers: { cookie: this.options.browserSession.cookie, upgrade: "websocket" } },
    );
  }

  #section(docId: string, sectionId: string) {
    return `/documents/${encodeURIComponent(docId)}/sections/${encodeURIComponent(sectionId)}`;
  }

  async #request<T>(operation: SuccessOperation, method: HttpMethod, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#origin}/api/v1${path}`, {
        method,
        signal: controller.signal,
        headers: {
          ...(this.options.humanSession
            ? {
                cookie: this.options.humanSession.cookie,
                ...(["GET", "HEAD"].includes(method) ? {} : { origin: this.#origin }),
              }
            : this.options.browserSession
            ? {
                cookie: this.options.browserSession.cookie,
                ...(["GET", "HEAD"].includes(method)
                  ? {}
                  : { origin: this.#origin, "x-amethyst-csrf": this.options.browserSession.csrfToken }),
              }
            : {
                authorization: `Bearer ${this.options.apiKey}`,
                "x-amethyst-agent-id": this.options.agentId!,
                ...(this.options.tenantId ? { "x-amethyst-tenant-id": this.options.tenantId } : {}),
              }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          "x-amethyst-client": "sdk",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (cause) {
      clearTimeout(timeout);
      throw new AmethystApiError(0, "invalid_response", "The Amethyst API request failed.", true, { cause });
    }
    try {
      const payload: unknown = await response.json();
      if (!response.ok) {
        if (isErrorEnvelope(payload)) {
          throw new AmethystApiError(response.status, payload.error.code, payload.error.message, payload.error.retryable);
        }
        throw new AmethystApiError(response.status, "invalid_response", "The server returned an invalid error response.", false);
      }
      if (!isDataEnvelope(payload) || !SUCCESS_VALIDATORS[operation](payload.data)) {
        throw new AmethystApiError(response.status, "invalid_response", "The server returned an invalid success response.", false);
      }
      return payload.data as T;
    } catch (cause) {
      if (cause instanceof AmethystApiError) throw cause;
      if (controller.signal.aborted) {
        throw new AmethystApiError(0, "invalid_response", "The Amethyst API request timed out.", true, { cause });
      }
      throw new AmethystApiError(response.status, "invalid_response", "The server returned invalid JSON.", false, {
        cause,
      });
    } finally {
      clearTimeout(timeout);
    }
  }
}

export type BrowserSessionBootstrap = Schema<"BrowserSessionBootstrap"> & { sessionCookie: string };

/** Exchanges an invite from trusted server code and returns only the cookie pair, not Set-Cookie attributes. */
export async function exchangeBrowserInvite(options: {
  origin: string;
  inviteToken: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}): Promise<BrowserSessionBootstrap> {
  const origin = new URL(options.origin);
  if (origin.pathname !== "/" || origin.search || origin.hash) {
    throw new TypeError("Invite exchange origin must not include a path, query, or fragment.");
  }
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && isLoopback(origin.hostname))) {
    throw new TypeError("Invite exchange requires HTTPS except for loopback local development.");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  let response: Response;
  let payload: unknown;
  try {
    response = await (options.fetch ?? globalThis.fetch)(`${origin.origin}/api/v1/browser/invites/exchange`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json", origin: origin.origin },
      body: JSON.stringify({ inviteToken: options.inviteToken }),
    });
    payload = await response.json();
  } catch (cause) {
    throw new AmethystApiError(
      0,
      "invalid_response",
      controller.signal.aborted ? "The invite exchange timed out." : "The invite exchange request failed.",
      true,
      { cause },
    );
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok || !isDataEnvelope(payload) || !isBrowserBootstrap(payload.data)) {
    if (isErrorEnvelope(payload)) {
      throw new AmethystApiError(response.status, payload.error.code, payload.error.message, payload.error.retryable);
    }
    throw new AmethystApiError(response.status, "invalid_response", "The server returned an invalid invite response.", false);
  }
  const sessionCookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (!sessionCookie) throw new AmethystApiError(response.status, "invalid_response", "The invite response omitted its session cookie.", false);
  return { ...payload.data, sessionCookie };
}

function isBrowserBootstrap(value: unknown): value is Schema<"BrowserSessionBootstrap"> {
  return typeof value === "object" && value !== null &&
    "csrfToken" in value && typeof value.csrfToken === "string" &&
    "expiresAt" in value && typeof value.expiresAt === "number" &&
    "docId" in value && typeof value.docId === "string" &&
    "principalId" in value && typeof value.principalId === "string" &&
    "role" in value && ["viewer", "editor"].includes(String(value.role));
}

export class AmethystRealtimeGapError extends Error {
  constructor(readonly gap: Schema<"DocumentEventGap">) {
    super("The document event cursor is outside retained history; resync the document.");
    this.name = "AmethystRealtimeGapError";
  }
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timeout = setTimeout(resolve, Math.max(0, milliseconds));
    signal?.addEventListener("abort", () => { clearTimeout(timeout); resolve(); }, { once: true });
  });
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function isDataEnvelope(value: unknown): value is { data: unknown } {
  return typeof value === "object" && value !== null && "data" in value;
}

const ERROR_CODES: ReadonlySet<string> = new Set([
  "unauthorized", "forbidden", "tenant_required", "invalid_request", "resource_not_found", "stale_version", "conflict",
  "limit_exceeded", "service_unavailable", "internal", "configuration_error", "request_too_large", "method_not_allowed",
]);

function isErrorEnvelope(
  value: unknown,
): value is { error: { code: Schema<"ErrorCode">; message: string; retryable: boolean } } {
  if (typeof value !== "object" || value === null || !("error" in value)) return false;
  const error = value.error;
  return typeof error === "object" && error !== null && "code" in error && ERROR_CODES.has(String(error.code)) && "message" in error && typeof error.message === "string" && "retryable" in error && typeof error.retryable === "boolean";
}
