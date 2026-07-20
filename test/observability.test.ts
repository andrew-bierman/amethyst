import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { observeRequest, REQUEST_ID_HEADER, type RequestCompletedEvent } from "../src/observability.ts";

let sequence = 0;

async function credentials() {
  sequence += 1;
  const agentId = `observability-agent-${sequence}`;
  const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "observability test");
  if (!minted.ok || !minted.apiKey) throw new Error("mint failed");
  return { agentId, apiKey: minted.apiKey };
}

async function api(
  auth: Awaited<ReturnType<typeof credentials>>,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-amethyst-agent-id", auth.agentId);
  headers.set("authorization", `Bearer ${auth.apiKey}`);
  if (init.body) headers.set("content-type", "application/json");
  return worker.fetch(
    new Request(`https://worker.example/api/v1${path}`, { ...init, headers }),
    env,
    createExecutionContext(),
  );
}

async function data<T>(response: Response): Promise<T> {
  expect(response.ok).toBe(true);
  return ((await response.json()) as { data: T }).data;
}

describe("request observability", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns a server-generated request ID and logs normalized metadata", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const secretPath = "/api/v1/documents/private-document/sections/private-section";
    const response = await worker.fetch(
      new Request(`https://worker.example${secretPath}?token=never-log-this`, {
        headers: { authorization: "Bearer never-log-this", "x-amethyst-request-id": "caller-controlled" },
      }),
      env,
      createExecutionContext(),
    );

    const requestId = response.headers.get(REQUEST_ID_HEADER);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestId).not.toBe("caller-controlled");
    expect(info).toHaveBeenCalledOnce();

    const event = info.mock.calls[0]![0] as RequestCompletedEvent;
    expect(event).toMatchObject({
      schemaVersion: 1,
      event: "http.request.completed",
      requestId,
      environment: "local",
      method: "GET",
      surface: "rest",
      route: "/api/v1/*",
      status: 401,
      outcome: "client_error",
      errorCategory: "authentication",
    });
    expect(event.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(event)).not.toMatch(
      /private-document|private-section|never-log-this|authorization|token/i,
    );
  });

  it("does not emit unmatched paths or query values", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await worker.fetch(
      new Request("https://worker.example/a-secret-path?document=secret"),
      env,
      createExecutionContext(),
    );

    const event = info.mock.calls[0]![0] as RequestCompletedEvent;
    expect(event).toMatchObject({ surface: "unknown", route: "unmatched", status: 404 });
    expect(JSON.stringify(event)).not.toMatch(/a-secret-path|document|secret/i);
  });

  it("normalizes extension methods so caller values cannot enter telemetry", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const request = new Request("https://worker.example/mcp");
    Object.defineProperty(request, "method", { value: "SECRET-METHOD" });
    await observeRequest(request, env, async () => {
      return new Response(null, { status: 204 });
    });

    const event = info.mock.calls[0]![0] as RequestCompletedEvent;
    expect(event.method).toBe("OTHER");
    expect(JSON.stringify(event)).not.toContain("SECRET-METHOD");
  });

  it("correlates immutable ordinary responses", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const response = await observeRequest(
      new Request("https://worker.example/api/auth/callback/secret"),
      env,
      async () => {
        return Response.redirect("https://app.example/signed-in");
      },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get(REQUEST_ID_HEADER)).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(info.mock.calls[0]![0])).not.toMatch(/callback|secret|signed-in/i);
  });

  it("returns a sanitized correlated response when the handler throws", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const response = await observeRequest(
      new Request("https://worker.example/api/v1/documents"),
      env,
      async () => {
        throw new Error("sensitive failure detail");
      },
    );

    const requestId = response.headers.get(REQUEST_ID_HEADER);
    expect(response.status).toBe(500);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await response.json()).toEqual({
      error: { code: "internal", message: "The operation could not be completed.", retryable: true },
    });
    expect(info).toHaveBeenCalledOnce();
    expect(info.mock.calls[0]![0]).toMatchObject({ requestId, status: 500, errorCategory: "server" });
    expect(JSON.stringify(info.mock.calls[0]![0])).not.toContain("sensitive failure detail");
  });

  it("does not let telemetry failures alter a successful response", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {
      throw new Error("logging unavailable");
    });
    const response = await observeRequest(new Request("https://worker.example/"), env, async () => {
      return Response.json({ status: "ok" });
    });

    expect(response.status).toBe(200);
    expect(response.headers.get(REQUEST_ID_HEADER)).toMatch(/^[0-9a-f-]{36}$/);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("correlates a REST update across adapter, coordinator, and section without content", async () => {
    const auth = await credentials();
    const document = await data<{ docId: string }>(
      await api(auth, "/documents", {
        method: "POST",
        body: JSON.stringify({ title: "Private title", operationId: `trace-${sequence}` }),
      }),
    );
    const section = await data<{ sectionId: string }>(
      await api(auth, `/documents/${document.docId}/sections`, {
        method: "POST",
        body: JSON.stringify({ title: "Private section" }),
      }),
    );
    const baseline = await data<{ baseVersion: string }>(
      await api(auth, `/documents/${document.docId}/sections/${section.sectionId}`),
    );

    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const response = await api(auth, `/documents/${document.docId}/sections/${section.sectionId}`, {
      method: "PUT",
      headers: { "x-amethyst-request-id": "caller-controlled" },
      body: JSON.stringify({ markdown: "Never log this Markdown", baseVersion: baseline.baseVersion }),
    });
    expect(response.status).toBe(200);

    const requestId = response.headers.get(REQUEST_ID_HEADER);
    expect(requestId).not.toBe("caller-controlled");
    const events = info.mock.calls.map(([event]) => event as Record<string, unknown>);
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "http.request.completed", requestId, outcome: "success" }),
        expect.objectContaining({
          event: "operation.completed",
          requestId,
          layer: "coordinator",
          operation: "section.update",
          outcome: "success",
        }),
        expect.objectContaining({
          event: "operation.completed",
          requestId,
          layer: "section",
          operation: "section.update",
          outcome: "success",
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toMatch(
      /Private title|Private section|Never log this Markdown|observability-agent/i,
    );

    info.mockClear();
    const conflict = await api(auth, `/documents/${document.docId}/sections/${section.sectionId}`, {
      method: "PUT",
      body: JSON.stringify({ markdown: "Conflicting private Markdown", baseVersion: baseline.baseVersion }),
    });
    const conflictBody = (await conflict.json()) as { data: { status: string } };
    expect(conflictBody.data.status).toBe("conflict");
    const conflictRequestId = conflict.headers.get(REQUEST_ID_HEADER);
    const conflictEvents = info.mock.calls.map(([event]) => event as Record<string, unknown>);
    expect(conflictEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "http.request.completed", requestId: conflictRequestId }),
        expect.objectContaining({
          event: "operation.completed",
          requestId: conflictRequestId,
          layer: "coordinator",
          outcome: "conflict",
        }),
        expect.objectContaining({
          event: "operation.completed",
          requestId: conflictRequestId,
          layer: "section",
          outcome: "conflict",
        }),
      ]),
    );
    expect(JSON.stringify(conflictEvents)).not.toContain("Conflicting private Markdown");
  });
});
