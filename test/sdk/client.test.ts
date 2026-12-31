import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  AmethystApiError,
  AmethystClient,
  AmethystRealtimeGapError,
  exchangeBrowserInvite,
} from "../../packages/sdk/src/index.ts";
import worker from "../../src/index.ts";

let sequence = 0;
async function client(label: string) {
  sequence += 1;
  const agentId = `sdk-${label}-${sequence}`;
  const credential = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "SDK test");
  if (!credential.ok || !credential.apiKey) throw new Error("credential setup failed");
  const workerFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const context = createExecutionContext();
    const response = await worker.fetch(request, env, context);
    await waitOnExecutionContext(context);
    return response;
  };
  return new AmethystClient({
    origin: "https://worker.example",
    agentId,
    apiKey: credential.apiKey,
    fetch: workerFetch,
  });
}

describe("generated Amethyst SDK", () => {
  it("completes a REST-only typed golden path", async () => {
    const sdk = await client("owner");
    const document = await sdk.createDocument({ title: "SDK plan", operationId: `sdk-create-${sequence}` });
    const browserInvite = await sdk.createBrowserInvite(document.docId, {
      principalId: `browser-sdk-${sequence}`,
      role: "viewer",
      expiresInSeconds: 300,
    });
    expect(browserInvite.inviteToken).toContain(".");
    const section = await sdk.createSection(document.docId, { title: "Architecture" });
    const baseline = await sdk.readSection(document.docId, section.sectionId);
    const update = await sdk.updateSection(document.docId, section.sectionId, {
      markdown: "Use the public contract.",
      baseVersion: baseline.baseVersion,
    });
    expect(update.status).toBe("applied");
    await sdk.claimSection(document.docId, section.sectionId);
    expect(await sdk.readClaims(document.docId)).toHaveLength(1);
    const projection = await sdk.getMarkdownProjection(document.docId);
    expect(projection.markdown).toContain("Use the public contract.");
  });

  it("throws a strict typed error for contract errors", async () => {
    const sdk = await client("error");
    const error = await sdk.getDocumentMetadata("unknown").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AmethystApiError);
    expect(error).toMatchObject({ status: 404, code: "resource_not_found", retryable: false });
  });

  it("preserves retryable emergency shutdown errors", async () => {
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "service_unavailable",
              message: "Document writes are temporarily disabled.",
              retryable: true,
            },
          },
          { status: 503 },
        ),
    });
    expect(
      await sdk.createDocument({ title: "Blocked", operationId: "blocked" }).catch((cause) => cause),
    ).toBeInstanceOf(AmethystApiError);
    expect(await sdk.listDocuments().catch((cause) => cause)).toMatchObject({
      status: 503,
      code: "service_unavailable",
      retryable: true,
    });
  });

  it("sends the tenant authority for organization-owned agent credentials", async () => {
    let request: Request | undefined;
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "planning-agent",
      apiKey: "tenant-key",
      tenantId: "engineering-org",
      fetch: async (input, init) => {
        request = new Request(input, init);
        return Response.json({ data: [] });
      },
    });

    await sdk.listDocuments();
    expect(request?.headers.get("x-amethyst-agent-id")).toBe("planning-agent");
    expect(request?.headers.get("x-amethyst-tenant-id")).toBe("engineering-org");
  });

  it("uses a Better Auth cookie for tenant credential administration", async () => {
    let request: Request | undefined;
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      humanSession: { cookie: "__Secure-better-auth.session_token=signed" },
      fetch: async (input, init) => {
        request = new Request(input, init);
        return Response.json({
          data: {
            tenantId: "engineering-org",
            agentId: "planning-agent",
            credentialId: "credential-id",
            apiKey: "returned-once",
          },
        });
      },
    });

    await sdk.mintTenantAgentCredential("planning-agent", { reason: "onboard repository agent" });
    expect(request?.headers.get("cookie")).toContain("better-auth.session_token");
    expect(request?.headers.get("origin")).toBe("https://worker.example");
    expect(request?.headers.get("authorization")).toBeNull();
  });

  it("normalizes network and invalid JSON failures to typed SDK errors", async () => {
    const network = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () => {
        throw new TypeError("offline");
      },
    });
    expect(await network.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 0,
      retryable: true,
    });
    const invalidJson = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () => new Response("not-json", { status: 502 }),
    });
    expect(await invalidJson.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 502,
      retryable: false,
    });
    expect(
      () =>
        new AmethystClient({
          origin: "https://worker.example/api/v1",
          agentId: "agent",
          apiKey: "key",
        }),
    ).toThrow("must not include a path");
    expect(
      () => new AmethystClient({ origin: "http://amethyst.example", agentId: "agent", apiKey: "key" }),
    ).toThrow("requires HTTPS");
  });

  it("keeps the timeout active while reading a never-ending response body", async () => {
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      timeoutMs: 10,
      fetch: async (_input, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(await sdk.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 0,
      retryable: true,
      message: "The Amethyst API request timed out.",
    });
  });

  it("rejects operation-specific malformed success data", async () => {
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () => Response.json({ data: [{ docId: 42, title: "wrong" }] }),
    });
    expect(await sdk.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 200,
    });
  });

  it("supports the server-only browser session transport without an API key", async () => {
    const requests: Request[] = [];
    const browserFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.endsWith("/browser/invites/exchange")) {
        return Response.json(
          {
            data: {
              csrfToken: "csrf",
              expiresAt: 42,
              docId: "doc",
              role: "editor",
              principalId: "browser:id",
            },
          },
          { status: 201, headers: { "set-cookie": "__Host-amethyst_session=secret; HttpOnly" } },
        );
      }
      return Response.json({ data: [] });
    };
    const exchanged = await exchangeBrowserInvite({
      origin: "https://worker.example",
      inviteToken: "invite.secret",
      fetch: browserFetch,
    });
    expect(exchanged.sessionCookie).toBe("__Host-amethyst_session=secret");
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      browserSession: { cookie: exchanged.sessionCookie, csrfToken: exchanged.csrfToken },
      fetch: browserFetch,
    });
    await sdk.listDocuments();
    expect(requests.at(-1)?.headers.get("cookie")).toBe(exchanged.sessionCookie);
    expect(requests.at(-1)?.headers.get("authorization")).toBeNull();
  });

  it("rejects insecure invite origins and times out while parsing the response body", async () => {
    await expect(
      exchangeBrowserInvite({ origin: "http://worker.example", inviteToken: "invite" }),
    ).rejects.toThrow("requires HTTPS");
    const error = await exchangeBrowserInvite({
      origin: "https://worker.example",
      inviteToken: "invite",
      timeoutMs: 5,
      fetch: async (_input, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            },
          }),
        ),
    }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 0, retryable: true, message: "The invite exchange timed out." });
  });
});

describe("section claim and reconcile helpers", () => {
  type FakeState = {
    markdown: string;
    version: number;
    failClaim?: boolean;
    failRelease?: boolean;
    failRead?: boolean;
    conflictOnce?: boolean;
    alwaysConflict?: boolean;
  };

  function makeClient(state: FakeState) {
    const calls: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname.replace(/^\/api\/v1/, "");
      calls.push(`${request.method} ${path}`);
      if (path.endsWith("/claim") && request.method === "PUT") {
        if (state.failClaim) {
          return Response.json(
            { error: { code: "conflict", message: "Already claimed.", retryable: false } },
            { status: 409 },
          );
        }
        return Response.json({ data: null });
      }
      if (path.endsWith("/claim") && request.method === "DELETE") {
        if (state.failRelease) {
          return Response.json(
            { error: { code: "internal", message: "Release failed.", retryable: true } },
            { status: 500 },
          );
        }
        return Response.json({ data: null });
      }
      if (request.method === "GET" && /\/sections\/[^/]+$/.test(path)) {
        if (state.failRead) {
          return Response.json(
            { error: { code: "internal", message: "Read failed.", retryable: false } },
            { status: 500 },
          );
        }
        return Response.json({ data: { markdown: state.markdown, baseVersion: `v${state.version}` } });
      }
      if (request.method === "PUT" && /\/sections\/[^/]+$/.test(path)) {
        const body = (await request.json()) as { markdown: string; baseVersion: string };
        if (state.conflictOnce) {
          state.conflictOnce = false;
          state.version += 1;
          state.markdown = "Concurrent edit.";
        }
        if (state.alwaysConflict || body.baseVersion !== `v${state.version}`) {
          return Response.json({
            data: {
              status: "conflict",
              code: "overlapping_changes",
              recovery: "re_read_and_retry",
              message: "Overlapping changes.",
              markdown: state.markdown,
              baseVersion: `v${state.version}`,
            },
          });
        }
        state.markdown = body.markdown;
        state.version += 1;
        return Response.json({
          data: { status: "applied", markdown: body.markdown, baseVersion: `v${state.version}` },
        });
      }
      throw new Error(`unexpected request ${request.method} ${path}`);
    };
    return {
      sdk: new AmethystClient({
        origin: "https://worker.example",
        agentId: "agent",
        apiKey: "key",
        fetch: fetchMock,
      }),
      calls,
    };
  }

  it("claims, passes the snapshot to the callback, and releases", async () => {
    const { sdk, calls } = makeClient({ markdown: "Original.", version: 1 });
    const result = await sdk.withSectionClaim("doc", "section", async (snapshot) => {
      expect(snapshot).toEqual({ markdown: "Original.", baseVersion: "v1" });
      return "done";
    });
    expect(result).toBe("done");
    expect(calls).toEqual([
      "PUT /documents/doc/sections/section/claim",
      "GET /documents/doc/sections/section",
      "DELETE /documents/doc/sections/section/claim",
    ]);
  });

  it("releases the claim and propagates the callback error", async () => {
    const { sdk, calls } = makeClient({ markdown: "Original.", version: 1 });
    const failure = new Error("callback failed");
    await expect(
      sdk.withSectionClaim("doc", "section", () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(calls.at(-1)).toBe("DELETE /documents/doc/sections/section/claim");
  });

  it("does not run the callback or release when the claim fails", async () => {
    const { sdk, calls } = makeClient({ markdown: "Original.", version: 1, failClaim: true });
    let ran = false;
    await expect(
      sdk.withSectionClaim("doc", "section", () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(ran).toBe(false);
    expect(calls).toEqual(["PUT /documents/doc/sections/section/claim"]);
  });

  it("does not run the callback but releases the claim when the initial read fails", async () => {
    const { sdk, calls } = makeClient({ markdown: "Original.", version: 1, failRead: true });
    let ran = false;
    await expect(
      sdk.withSectionClaim("doc", "section", () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ status: 500 });
    expect(ran).toBe(false);
    expect(calls).toEqual([
      "PUT /documents/doc/sections/section/claim",
      "GET /documents/doc/sections/section",
      "DELETE /documents/doc/sections/section/claim",
    ]);
  });

  it("surfaces a release failure only when the callback succeeded", async () => {
    const { sdk } = makeClient({ markdown: "Original.", version: 1, failRelease: true });
    await expect(sdk.withSectionClaim("doc", "section", () => "ok")).rejects.toMatchObject({ status: 500 });
  });

  it("reconciles a conflict by re-reading and rebuilding against fresh content", async () => {
    const state: FakeState = { markdown: "Original.", version: 1, conflictOnce: true };
    const { sdk, calls } = makeClient(state);
    const seen: string[] = [];
    const result = await sdk.updateSectionWithReconcile("doc", "section", (snapshot) => {
      seen.push(snapshot.baseVersion);
      return `${snapshot.markdown}\n\nAppended.`;
    });
    expect(result).toMatchObject({ status: "applied", markdown: "Concurrent edit.\n\nAppended." });
    expect(seen).toEqual(["v1", "v2"]);
    expect(calls.filter((call) => call.startsWith("GET"))).toHaveLength(2);
    expect(calls.filter((call) => call.startsWith("PUT"))).toHaveLength(2);
  });

  it("returns the final conflict after exhausting maxAttempts", async () => {
    const state: FakeState = { markdown: "Original.", version: 1, alwaysConflict: true };
    const { sdk, calls } = makeClient(state);
    const result = await sdk.updateSectionWithReconcile("doc", "section", "Replacement.", { maxAttempts: 2 });
    expect(result.status).toBe("conflict");
    expect(calls.filter((call) => call.startsWith("PUT"))).toHaveLength(2);
  });

  it("rejects a non-positive maxAttempts", async () => {
    const { sdk } = makeClient({ markdown: "Original.", version: 1 });
    await expect(
      sdk.updateSectionWithReconcile("doc", "section", "x", { maxAttempts: 0 }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

describe("bounded exponential-backoff retry", () => {
  function retryClient(responses: Response[], retry?: object) {
    let calls = 0;
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 4, jitter: false, ...retry },
      fetch: async () => responses[Math.min(calls++, responses.length - 1)]!,
    });
    return { sdk, calls: () => calls };
  }
  const unavailable = () =>
    Response.json(
      { error: { code: "service_unavailable", message: "busy", retryable: true } },
      { status: 503 },
    );
  const ok = () => Response.json({ data: [] });

  it("retries retryable errors until success", async () => {
    const { sdk, calls } = retryClient([unavailable(), unavailable(), ok()]);
    await expect(sdk.listDocuments()).resolves.toEqual([]);
    expect(calls()).toBe(3);
  });

  it("does not retry non-retryable errors", async () => {
    const { sdk, calls } = retryClient([
      Response.json(
        { error: { code: "resource_not_found", message: "gone", retryable: false } },
        { status: 404 },
      ),
    ]);
    await expect(sdk.listDocuments()).rejects.toMatchObject({ status: 404, retryable: false });
    expect(calls()).toBe(1);
  });

  it("stops after maxAttempts and surfaces the last error", async () => {
    const { sdk, calls } = retryClient([unavailable(), unavailable(), unavailable()], { maxAttempts: 2 });
    await expect(sdk.listDocuments()).rejects.toMatchObject({ status: 503, retryable: true });
    expect(calls()).toBe(2);
  });

  it("does not retry POST mutations whose outcome is ambiguous after a failure", async () => {
    const { sdk, calls } = retryClient([unavailable(), ok()]);
    await expect(sdk.createDocument({ title: "Once", operationId: "once" })).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
    expect(calls()).toBe(1);
  });

  it("retries idempotent PUT mutations", async () => {
    const { sdk, calls } = retryClient([unavailable(), Response.json({ data: null })]);
    await expect(sdk.claimSection("doc", "section")).resolves.toBeNull();
    expect(calls()).toBe(2);
  });

  it("rejects an invalid maxAttempts", () => {
    expect(
      () =>
        new AmethystClient({
          origin: "https://worker.example",
          agentId: "agent",
          apiKey: "key",
          retry: { maxAttempts: 0 },
        }),
    ).toThrow("maxAttempts");
  });
});

class FakeSocket {
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly sent: string[] = [];
  readyState = 1;
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.emit("close", {});
  }
  emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  message(data: unknown) {
    this.emit("message", { data: typeof data === "string" ? data : JSON.stringify(data) });
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const eventFrame = (cursor: number) => ({
  type: "event",
  event: { cursor, type: "content", occurredAt: 1, actorId: "a", operation: "update" },
});

describe("WebSocket realtime subscription", () => {
  function realtimeClient() {
    const sockets: FakeSocket[] = [];
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () => Response.json({ data: [] }),
    });
    const createWebSocket = (url: string) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    };
    return { sdk, sockets, createWebSocket };
  }

  async function collect(gen: AsyncGenerator<unknown, void, void>, events: unknown[]) {
    for await (const event of gen) events.push(event);
  }

  it("yields events and ACKs each cursor", async () => {
    const { sdk, sockets, createWebSocket } = realtimeClient();
    const events: unknown[] = [];
    const done = collect(
      sdk.subscribeDocumentRealtime("doc", {
        afterCursor: 2,
        createWebSocket,
        reconnect: { maxAttempts: 2, baseDelayMs: 1, jitter: false },
      }),
      events,
    );
    await tick();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain("afterCursor=2");
    sockets[0]!.message(eventFrame(3));
    await tick();
    expect(events).toEqual([
      { cursor: 3, type: "content", occurredAt: 1, actorId: "a", operation: "update" },
    ]);
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ type: "ack", cursor: 3 })]);
    sockets[0]!.close();
    await tick();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toContain("afterCursor=3");
    sockets[1]!.close();
    await expect(done).rejects.toMatchObject({ status: 0, retryable: true });
  });

  it("reconnects from the last cursor after a drop", async () => {
    const { sdk, sockets, createWebSocket } = realtimeClient();
    const events: unknown[] = [];
    const done = collect(
      sdk.subscribeDocumentRealtime("doc", {
        createWebSocket,
        reconnect: { maxAttempts: 3, baseDelayMs: 1, jitter: false },
      }),
      events,
    );
    await tick();
    sockets[0]!.message(eventFrame(1));
    await tick();
    expect(events).toHaveLength(1);
    sockets[0]!.close();
    await tick();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toContain("afterCursor=1");
    sockets[1]!.close();
    await tick();
    expect(sockets).toHaveLength(3);
    sockets[2]!.close();
    await expect(done).rejects.toMatchObject({ status: 0, retryable: true });
  });

  it("recovers from a gap via onGap and resumes from the returned cursor", async () => {
    const { sdk, sockets, createWebSocket } = realtimeClient();
    const events: unknown[] = [];
    const done = collect(
      sdk.subscribeDocumentRealtime("doc", {
        createWebSocket,
        onGap: (gap) => {
          expect(gap).toMatchObject({ status: "gap", cursor: 9, action: "resync_document" });
          return 9;
        },
        reconnect: { maxAttempts: 3, baseDelayMs: 1, jitter: false },
      }),
      events,
    );
    await tick();
    sockets[0]!.message({ type: "gap", cursor: 9, action: "resync_document" });
    await tick();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toContain("afterCursor=9");
    sockets[1]!.close();
    await tick();
    expect(sockets).toHaveLength(3);
    sockets[2]!.close();
    await expect(done).rejects.toMatchObject({ status: 0, retryable: true });
  });

  it("throws a gap error without onGap", async () => {
    const { sdk, sockets, createWebSocket } = realtimeClient();
    const events: unknown[] = [];
    const done = collect(sdk.subscribeDocumentRealtime("doc", { createWebSocket }), events);
    await tick();
    sockets[0]!.message({ type: "gap", cursor: 4, action: "resync_document" });
    await expect(done).rejects.toBeInstanceOf(AmethystRealtimeGapError);
  });

  it("uses the default factory with auth headers on the upgrade", async () => {
    const socket = new FakeSocket("ws://worker.example/stream");
    let upgradeRequest: Request | undefined;
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async (input, init) => {
        upgradeRequest = new Request(input, init);
        const response = new Response(null, { status: 200 });
        Object.defineProperty(response, "webSocket", { value: socket });
        return response;
      },
    });
    const events: unknown[] = [];
    const done = collect(
      sdk.subscribeDocumentRealtime("doc", { reconnect: { maxAttempts: 1, baseDelayMs: 1, jitter: false } }),
      events,
    );
    await tick();
    // fetch rejects ws:/wss: URLs, so the upgrade must use the http(s) form
    // of the same path; the ws(s) form is only for the `new WebSocket` fallback.
    expect(upgradeRequest?.url).toBe(
      "https://worker.example/api/v1/documents/doc/events/stream?afterCursor=0",
    );
    expect(upgradeRequest?.headers.get("authorization")).toBe("Bearer key");
    expect(upgradeRequest?.headers.get("x-amethyst-agent-id")).toBe("agent");
    expect(upgradeRequest?.headers.get("upgrade")).toBe("websocket");
    socket.close();
    await expect(done).rejects.toMatchObject({ status: 0, retryable: true });
  });

  it("surfaces a 401 from the upgrade instead of retrying a generic error", async () => {
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "bad",
      fetch: async () =>
        Response.json(
          {
            error: { code: "unauthorized", message: "Valid API credentials are required.", retryable: false },
          },
          { status: 401 },
        ),
    });
    await expect(
      collect(
        sdk.subscribeDocumentRealtime("doc", {
          reconnect: { maxAttempts: 2, baseDelayMs: 1, jitter: false },
        }),
        [],
      ),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("terminates when aborted while idle", async () => {
    const { sdk, sockets, createWebSocket } = realtimeClient();
    const controller = new AbortController();
    const done = collect(
      sdk.subscribeDocumentRealtime("doc", {
        createWebSocket,
        signal: controller.signal,
        reconnect: { maxAttempts: 3, baseDelayMs: 1, jitter: false },
      }),
      [],
    );
    await tick();
    expect(sockets).toHaveLength(1);
    controller.abort();
    await expect(
      Promise.race([
        done,
        new Promise((_, reject) => setTimeout(() => reject(new Error("generator hung after abort")), 500)),
      ]),
    ).resolves.toBeUndefined();
  });

  it("resets the reconnect budget on progress even when the connection errors", async () => {
    const { sdk, sockets, createWebSocket } = realtimeClient();
    const events: unknown[] = [];
    const done = collect(
      sdk.subscribeDocumentRealtime("doc", {
        createWebSocket,
        reconnect: { maxAttempts: 2, baseDelayMs: 1, jitter: false },
      }),
      events,
    );
    await tick();
    sockets[0]!.message(eventFrame(1));
    await tick();
    sockets[0]!.emit("error", {});
    await tick();
    expect(sockets).toHaveLength(2);
    sockets[1]!.message(eventFrame(2));
    await tick();
    sockets[1]!.emit("error", {});
    await tick();
    expect(sockets).toHaveLength(3);
    sockets[2]!.close();
    await expect(done).rejects.toMatchObject({ status: 0, retryable: true });
  });

  it("reports close frames and reconnects", async () => {
    const { sdk, sockets, createWebSocket } = realtimeClient();
    const closed: unknown[] = [];
    const events: unknown[] = [];
    const done = collect(
      sdk.subscribeDocumentRealtime("doc", {
        createWebSocket,
        onClose: (frame) => closed.push(frame),
        reconnect: { maxAttempts: 2, baseDelayMs: 1, jitter: false },
      }),
      events,
    );
    await tick();
    sockets[0]!.message({ type: "close", reason: "slow_consumer", action: "resync_document" });
    await tick();
    expect(closed).toEqual([{ type: "close", reason: "slow_consumer", action: "resync_document" }]);
    expect(sockets).toHaveLength(2);
    sockets[1]!.close();
    await expect(done).rejects.toMatchObject({ status: 0, retryable: true });
  });
});
