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
  /** Bounded exponential-backoff retry for retryable errors. Defaults to 3 attempts. */
  retry?: AmethystRetryOptions;
};

/** Retry policy for retryable errors (network failures, timeouts, `retryable: true` envelopes). */
export type AmethystRetryOptions = {
  /** Total attempts including the first. Must be a positive integer. Default 3. */
  maxAttempts?: number;
  /** Delay before the first retry; doubles each attempt. Default 100. */
  baseDelayMs?: number;
  /** Cap on any single delay. Default 2000. */
  maxDelayMs?: number;
  /** Full jitter: pick uniformly in [0, capped delay]. Default true. */
  jitter?: boolean;
};

/** Minimal WebSocket surface the realtime client needs; injectable for tests. */
export interface AmethystWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: any) => void): void;
  removeEventListener(type: "open" | "message" | "close" | "error", listener: (event: any) => void): void;
}

export type AmethystRealtimeOptions = {
  /** Cursor to resume after; defaults to 0 (replay everything retained). */
  afterCursor?: number;
  signal?: AbortSignal;
  /** Reconnect policy after a dropped connection. Defaults to 3 total connections. */
  reconnect?: AmethystRetryOptions;
  /** Called on a `gap` frame; return the cursor to resume from. Without it, a gap throws. */
  onGap?: (gap: Schema<"DocumentEventGap">) => Promise<number> | number;
  /** Called on a server `close` frame before reconnecting. */
  onClose?: (frame: Schema<"RealtimeCloseFrame">) => void;
  /**
   * Factory for the underlying socket; defaults to a fetch-based WebSocket
   * upgrade carrying the client's auth headers (a bare `WebSocket` cannot
   * set headers, so API-key auth would otherwise get a 401, never upgrade).
   * Receives the auth headers to use for the upgrade.
   */
  createWebSocket?: (
    url: string,
    headers: Record<string, string>,
  ) => AmethystWebSocketLike | Promise<AmethystWebSocketLike>;
};

function resolveRetry(options: AmethystRetryOptions | undefined): Required<AmethystRetryOptions> {
  const resolved: Required<AmethystRetryOptions> = {
    maxAttempts: options?.maxAttempts ?? 3,
    baseDelayMs: options?.baseDelayMs ?? 100,
    maxDelayMs: options?.maxDelayMs ?? 2000,
    jitter: options?.jitter ?? true,
  };
  if (!Number.isInteger(resolved.maxAttempts) || resolved.maxAttempts < 1) {
    throw new TypeError("retry.maxAttempts must be a positive integer.");
  }
  if (!(resolved.baseDelayMs >= 0) || !(resolved.maxDelayMs >= 0) || resolved.maxDelayMs < resolved.baseDelayMs) {
    throw new TypeError("retry delays must be non-negative and maxDelayMs must be >= baseDelayMs.");
  }
  return resolved;
}

function retryDelayMs(retry: Required<AmethystRetryOptions>, attempt: number): number {
  const capped = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** attempt);
  return retry.jitter ? Math.random() * capped : capped;
}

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
    resolveRetry(options.retry);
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
  /**
   * First-class WebSocket subscription: replays from `afterCursor`, ACKs
   * each event cursor, reconnects with bounded exponential backoff, and
   * recovers from `gap` frames via `onGap` (or throws AmethystRealtimeGapError).
   */
  async *subscribeDocumentRealtime(
    docId: string,
    options: AmethystRealtimeOptions = {},
  ): AsyncGenerator<Schema<"DocumentEvent">, void, void> {
    const reconnect = resolveRetry(options.reconnect);
    const createSocket =
      options.createWebSocket ??
      (async (url: string, headers: Record<string, string>) => {
        // fetch only accepts http:/https: URLs, so the upgrade request must
        // use the http(s) form; the ws(s) URL is kept only for the
        // `new WebSocket` fallback below.
        const httpUrl = url.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
        const response = await this.#fetch(httpUrl, { headers: { ...headers, upgrade: "websocket" } });
        const upgraded = (response as Response & { webSocket?: AmethystWebSocketLike }).webSocket;
        if (upgraded) return upgraded;
        if (response.status !== 101) {
          let payload: unknown;
          try {
            payload = await response.json();
          } catch {
            payload = undefined;
          }
          if (isErrorEnvelope(payload)) {
            throw new AmethystApiError(response.status, payload.error.code, payload.error.message, payload.error.retryable);
          }
          throw new AmethystApiError(response.status, "invalid_response", "The realtime upgrade failed.", response.status >= 500);
        }
        // Runtimes without Response.webSocket (browsers): cookies are sent
        // automatically on the upgrade, so a bare socket works there.
        return new WebSocket(url) as unknown as AmethystWebSocketLike;
      });
    let cursor = options.afterCursor ?? 0;
    let reconnects = 0;
    let lastError: unknown;
    while (!options.signal?.aborted) {
      let gotEvent = false;
      try {
        for await (const frame of this.#realtimeConnection(docId, cursor, options, createSocket)) {
          if (frame.type === "event") {
            gotEvent = true;
            cursor = frame.event.cursor;
            yield frame.event;
          } else if (frame.type === "gap") {
            if (!options.onGap) throw new AmethystRealtimeGapError({ status: "gap", cursor: frame.cursor, action: "resync_document" });
            cursor = await options.onGap({ status: "gap", cursor: frame.cursor, action: "resync_document" });
            break;
          } else {
            options.onClose?.(frame);
            break;
          }
        }
        if (options.signal?.aborted) return;
        if (gotEvent) reconnects = 0;
      } catch (cause) {
        if (options.signal?.aborted) return;
        if (cause instanceof AmethystRealtimeGapError) throw cause;
        // Progress resets the budget on the error path too, not only on a
        // clean close, so a connection that delivers an event then errors
        // counts the same as one that closes cleanly.
        if (gotEvent) reconnects = 0;
        lastError = cause;
      }
      if (options.signal?.aborted) return;
      reconnects += 1;
      // maxAttempts is the total number of connections, including the first
      // (matching the HTTP retry policy), not the number of reconnects.
      if (reconnects >= reconnect.maxAttempts) {
        throw lastError ?? new AmethystApiError(0, "invalid_response", "Realtime connection closed.", true);
      }
      await delay(retryDelayMs(reconnect, reconnects - 1), options.signal);
    }
  }

  async *#realtimeConnection(
    docId: string,
    afterCursor: number,
    options: AmethystRealtimeOptions,
    createSocket: (
      url: string,
      headers: Record<string, string>,
    ) => AmethystWebSocketLike | Promise<AmethystWebSocketLike>,
  ): AsyncGenerator<RealtimeFrame, void, void> {
    const url = `${this.#origin.replace(/^http/, "ws")}/api/v1/documents/${encodeURIComponent(docId)}/events/stream?afterCursor=${encodeURIComponent(String(afterCursor))}`;
    const socket = await createSocket(url, this.#authHeaders("GET"));
    const queue: RealtimeFrame[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let failure: unknown;
    const notify = () => { wake?.(); wake = undefined; };
    const onMessage = (event: { data?: unknown }) => {
      try {
        const frame = parseRealtimeFrame(typeof event.data === "string" ? event.data : "");
        if (frame) queue.push(frame);
      } catch { /* malformed frames are ignored; the server closes bad acks */ }
      notify();
    };
    const onClose = () => { done = true; notify(); };
    const onError = () => { failure ??= new AmethystApiError(0, "invalid_response", "Realtime connection failed.", true); done = true; notify(); };
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onError);
    try {
      while (!done && !options.signal?.aborted) {
        const frame = queue.shift();
        if (frame) {
          if (frame.type === "event") socket.send(JSON.stringify({ type: "ack", cursor: frame.event.cursor }));
          yield frame;
          continue;
        }
        if (failure) throw failure;
        // Abort-aware wait: a bare promise resolved only by notify() would
        // hang forever when the signal fires while no frame arrives.
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          const onAbort = () => resolve();
          options.signal?.addEventListener("abort", onAbort, { once: true });
          wake = () => {
            options.signal?.removeEventListener("abort", onAbort);
            resolve();
          };
        });
      }
      if (failure) throw failure;
    } finally {
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("error", onError);
      try { socket.close(); } catch { /* already closed */ }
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
   * initial read fails, the callback does not run; a failed read releases
   * the claim (best-effort) before the read error is rethrown.
   */
  async withSectionClaim<T>(
    docId: string,
    sectionId: string,
    callback: (snapshot: Schema<"SectionSnapshot">) => Promise<T> | T,
  ): Promise<T> {
    await this.claimSection(docId, sectionId);
    let snapshot: Schema<"SectionSnapshot">;
    try {
      snapshot = await this.readSection(docId, sectionId);
    } catch (cause) {
      // The callback never runs, so release the claim rather than leaking it
      // until server expiry; a release failure must not mask the read error.
      try {
        await this.releaseSection(docId, sectionId);
      } catch {
        /* read error takes precedence */
      }
      throw cause;
    }
    let result: T | undefined;
    let callbackError: unknown;
    let hasCallbackError = false;
    try {
      result = await callback(snapshot);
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

  /** Auth headers for a request, shared by REST calls and the WebSocket upgrade. */
  #authHeaders(method: HttpMethod): Record<string, string> {
    if (this.options.humanSession) {
      return {
        cookie: this.options.humanSession.cookie,
        ...(["GET", "HEAD"].includes(method) ? {} : { origin: this.#origin }),
      };
    }
    if (this.options.browserSession) {
      return {
        cookie: this.options.browserSession.cookie,
        ...(["GET", "HEAD"].includes(method)
          ? {}
          : { origin: this.#origin, "x-amethyst-csrf": this.options.browserSession.csrfToken }),
      };
    }
    return {
      authorization: `Bearer ${this.options.apiKey}`,
      "x-amethyst-agent-id": this.options.agentId!,
      ...(this.options.tenantId ? { "x-amethyst-tenant-id": this.options.tenantId } : {}),
    };
  }

  async #request<T>(operation: SuccessOperation, method: HttpMethod, path: string, body?: unknown): Promise<T> {
    const retry = resolveRetry(this.options.retry);
    // Only idempotent methods are retried: a network failure or timeout on a
    // POST may arrive after the server applied the mutation, and retrying
    // would duplicate it. GET/PUT/DELETE are safe to repeat.
    const idempotent = method === "GET" || method === "PUT" || method === "DELETE";
    let lastError: unknown;
    for (let attempt = 0; attempt < retry.maxAttempts; attempt++) {
      try {
        return await this.#requestOnce<T>(operation, method, path, body);
      } catch (cause) {
        lastError = cause;
        if (!idempotent || !(cause instanceof AmethystApiError) || !cause.retryable || attempt + 1 >= retry.maxAttempts) throw cause;
        await delay(retryDelayMs(retry, attempt));
      }
    }
    throw lastError;
  }

  async #requestOnce<T>(operation: SuccessOperation, method: HttpMethod, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#origin}/api/v1${path}`, {
        method,
        signal: controller.signal,
        headers: {
          ...this.#authHeaders(method),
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

type RealtimeFrame =
  | { type: "event"; event: Schema<"DocumentEvent"> }
  | { type: "gap"; cursor: number; action: "resync_document" }
  | { type: "close"; reason: string; action: string };

function parseRealtimeFrame(raw: string): RealtimeFrame | undefined {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (parsed.type === "event" && typeof parsed.event === "object" && parsed.event !== null &&
      Number.isSafeInteger((parsed.event as { cursor?: unknown }).cursor)) {
    return { type: "event", event: parsed.event as Schema<"DocumentEvent"> };
  }
  if (parsed.type === "gap" && Number.isSafeInteger(parsed.cursor) && parsed.action === "resync_document") {
    return { type: "gap", cursor: parsed.cursor as number, action: "resync_document" };
  }
  if (parsed.type === "close" && typeof parsed.reason === "string" && typeof parsed.action === "string") {
    return { type: "close", reason: parsed.reason, action: parsed.action };
  }
  return undefined;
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
