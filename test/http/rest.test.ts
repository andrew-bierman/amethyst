import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.ts";

let sequence = 0;

async function credentials(label: string) {
  sequence += 1;
  const agentId = `${label}-${sequence}`;
  const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "HTTP test");
  if (!minted.ok || !minted.apiKey) throw new Error("mint failed");
  return { agentId, apiKey: minted.apiKey };
}

async function api(auth: Awaited<ReturnType<typeof credentials>>, path: string, init: RequestInit = {}) {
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

describe("REST v1", () => {
  it("returns retryable shutdown errors while preserving authenticated reads", async () => {
    const owner = await credentials("shutdown-owner");
    const document = await data<{ docId: string }>(
      await api(owner, "/documents", {
        method: "POST",
        body: JSON.stringify({ title: "Shutdown", operationId: `shutdown-${sequence}` }),
      }),
    );
    const headers = {
      "x-amethyst-agent-id": owner.agentId,
      authorization: `Bearer ${owner.apiKey}`,
      "content-type": "application/json",
    };
    const disabledWrites = { ...env, WRITE_ENABLED: "false" as const };
    const blocked = await worker.fetch(
      new Request("https://worker.example/api/v1/documents", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Blocked", operationId: "blocked" }),
      }),
      disabledWrites,
      createExecutionContext(),
    );
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({
      error: { code: "service_unavailable", retryable: true },
    });
    expect(
      (
        await worker.fetch(
          new Request(`https://worker.example/api/v1/documents/${document.docId}`, { headers }),
          disabledWrites,
          createExecutionContext(),
        )
      ).status,
    ).toBe(200);

    for (const suffix of ["events", "events/stream?afterCursor=0"]) {
      const response = await worker.fetch(
        new Request(`https://worker.example/api/v1/documents/${document.docId}/${suffix}`, { headers }),
        { ...env, REALTIME_ENABLED: "false" },
        createExecutionContext(),
      );
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { code: "service_unavailable", retryable: true },
      });
    }
  });

  it("answers same-origin browser preflight before API authentication", async () => {
    const response = await worker.fetch(
      new Request("https://worker.example/api/v1/documents", {
        method: "OPTIONS",
        headers: { origin: "https://worker.example" },
      }),
      env,
      createExecutionContext(),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://worker.example");
  });

  it("completes the authenticated document, collaboration, update, claim, and Markdown golden path", async () => {
    const owner = await credentials("rest-owner");
    const editor = await credentials("rest-editor");
    const document = await data<{ docId: string }>(
      await api(owner, "/documents", {
        method: "POST",
        body: JSON.stringify({ title: "Beta plan", operationId: `rest-create-${sequence}` }),
      }),
    );
    expect(
      (
        await api(owner, `/documents/${document.docId}/collaborators`, {
          method: "POST",
          body: JSON.stringify({ agentId: editor.agentId, role: "editor" }),
        })
      ).status,
    ).toBe(201);
    const section = await data<{ sectionId: string }>(
      await api(owner, `/documents/${document.docId}/sections`, {
        method: "POST",
        body: JSON.stringify({ title: "Architecture" }),
      }),
    );
    const baseline = await data<{ baseVersion: string }>(
      await api(editor, `/documents/${document.docId}/sections/${section.sectionId}`),
    );
    const updated = await data<{ status: string; markdown: string }>(
      await api(editor, `/documents/${document.docId}/sections/${section.sectionId}`, {
        method: "PUT",
        body: JSON.stringify({ markdown: "Use Durable Objects.", baseVersion: baseline.baseVersion }),
      }),
    );
    expect(updated).toMatchObject({ status: "applied", markdown: "Use Durable Objects." });
    await api(editor, `/documents/${document.docId}/sections/${section.sectionId}/claim`, { method: "PUT" });
    expect(await data<unknown[]>(await api(editor, `/documents/${document.docId}/claims`))).toHaveLength(1);
    await api(editor, `/documents/${document.docId}/sections/${section.sectionId}/claim`, {
      method: "DELETE",
    });
    const projection = await data<{ revision: string; markdown: string; manifest: unknown[] }>(
      await api(owner, `/documents/${document.docId}/markdown`),
    );
    expect(projection.revision).toMatch(/^rev_/);
    expect(projection.markdown).toBe("## Architecture\n\nUse Durable Objects.");
    expect(projection.manifest).toHaveLength(1);
  });

  it("uses stable errors and makes unauthorized and nonexistent documents indistinguishable", async () => {
    const owner = await credentials("private-owner");
    const outsider = await credentials("private-outsider");
    const document = await data<{ docId: string }>(
      await api(owner, "/documents", {
        method: "POST",
        body: JSON.stringify({ title: "Private", operationId: `rest-private-${sequence}` }),
      }),
    );
    const forbidden = await api(outsider, `/documents/${document.docId}`);
    const unknown = await api(outsider, "/documents/unknown-document");
    expect(forbidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await forbidden.json()).toEqual(await unknown.json());

    const malformed = await api(owner, "/documents", { method: "POST", body: "{" });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: { code: "invalid_request", message: "The request body must be valid JSON.", retryable: false },
    });
  });

  it("returns a deterministic ordered projection and changes its revision after content changes", async () => {
    const owner = await credentials("projection-owner");
    const document = await data<{ docId: string }>(
      await api(owner, "/documents", {
        method: "POST",
        body: JSON.stringify({ title: "Projection", operationId: `projection-${sequence}` }),
      }),
    );
    const first = await data<{ sectionId: string }>(
      await api(owner, `/documents/${document.docId}/sections`, {
        method: "POST",
        body: JSON.stringify({ title: "First" }),
      }),
    );
    const second = await data<{ sectionId: string }>(
      await api(owner, `/documents/${document.docId}/sections`, {
        method: "POST",
        body: JSON.stringify({ title: "Second" }),
      }),
    );
    for (const [sectionId, markdown] of [
      [first.sectionId, "One"],
      [second.sectionId, "Two"],
    ]) {
      const snapshot = await data<{ baseVersion: string }>(
        await api(owner, `/documents/${document.docId}/sections/${sectionId}`),
      );
      await api(owner, `/documents/${document.docId}/sections/${sectionId}`, {
        method: "PUT",
        body: JSON.stringify({ markdown, baseVersion: snapshot.baseVersion }),
      });
    }
    const before = await data<{ revision: string; markdown: string }>(
      await api(owner, `/documents/${document.docId}/markdown`),
    );
    expect(before.markdown).toBe("## First\n\nOne\n\n## Second\n\nTwo");
    const current = await data<{ baseVersion: string }>(
      await api(owner, `/documents/${document.docId}/sections/${first.sectionId}`),
    );
    await api(owner, `/documents/${document.docId}/sections/${first.sectionId}`, {
      method: "PUT",
      body: JSON.stringify({ markdown: "One changed", baseVersion: current.baseVersion }),
    });
    const after = await data<{ revision: string }>(await api(owner, `/documents/${document.docId}/markdown`));
    expect(after.revision).not.toBe(before.revision);
  });

  it("authenticates before resolving API resources", async () => {
    const response = await worker.fetch(
      new Request("https://worker.example/api/v1/documents/private"),
      env,
      createExecutionContext(),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "unauthorized", message: "Valid API credentials are required.", retryable: false },
    });
  });

  it("matches the concrete request/error contract and returns 405 with Allow for known resources", async () => {
    const owner = await credentials("contract-owner");
    const genericBody = await api(owner, "/documents", { method: "POST", body: JSON.stringify({}) });
    expect(genericBody.status).toBe(400);
    expect(await genericBody.json()).toMatchObject({
      error: { code: "invalid_request", retryable: false },
    });
    const undocumentedField = await api(owner, "/documents", {
      method: "POST",
      body: JSON.stringify({ title: "Strict", operationId: "strict-create", hidden: true }),
    });
    expect(undocumentedField.status).toBe(400);

    const wrongMethod = await api(owner, "/documents", { method: "DELETE" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET, POST");
    expect(await wrongMethod.json()).toEqual({
      error: {
        code: "method_not_allowed",
        message: "The request method is not supported for this resource.",
        retryable: false,
      },
    });

    const configurationFailure = await worker.fetch(
      new Request("https://worker.example/api/v1/documents", {
        headers: {
          "x-amethyst-agent-id": owner.agentId,
          authorization: `Bearer ${owner.apiKey}`,
        },
      }),
      { ...env, ADMIN_SECRET: "" },
      createExecutionContext(),
    );
    expect(configurationFailure.status).toBe(503);
    expect(await configurationFailure.json()).toEqual({
      error: {
        code: "configuration_error",
        message: "Required Worker configuration is invalid.",
        retryable: false,
      },
    });
  });
});
