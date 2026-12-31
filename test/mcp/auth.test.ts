import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { LEGACY_TENANT_ID, tenantPrincipalId } from "../../src/auth/tenant.ts";
import worker, { validateConfiguration } from "../../src/index.ts";
import { AGENT_ID_HEADER, AGENT_TENANT_HEADER, authenticateRequest } from "../../src/mcp/auth.ts";
import type { Env } from "../../src/types.ts";

let counter = 0;

/** A fresh agent id per test, so tests never share a registry credential. */
function freshAgentId(): string {
  counter += 1;
  return `auth-test-agent-${counter}`;
}

async function mint(agentId: string, tenantId = LEGACY_TENANT_ID): Promise<string> {
  const result = await env.REGISTRY_DO.getByName("global").mintApiKey(
    agentId,
    "test-operator",
    "test setup",
    tenantId,
  );
  if (!result.ok || !result.apiKey) throw new Error("credential mint failed");
  return result.apiKey;
}

function operatorRequest(url: string, method: string, reason = "test operation"): Request {
  return new Request(url, {
    method,
    headers: {
      "x-amethyst-admin-secret": env.ADMIN_SECRET,
      "x-amethyst-operator-id": "test-operator",
      "content-type": "application/json",
    },
    body: JSON.stringify({ reason }),
  });
}

describe("authenticateRequest (U7 auth layer, KTD9)", () => {
  it("rejects a request with neither header, without ever calling the registry", async () => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      const outcome = await authenticateRequest(new Request("https://worker.example/mcp"), env);
      expect(outcome.ok).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects a request missing the agent-id header even with a valid-looking bearer token", async () => {
    const outcome = await authenticateRequest(
      new Request("https://worker.example/mcp", { headers: { authorization: "Bearer some-key" } }),
      env,
    );
    expect(outcome.ok).toBe(false);
  });

  it("rejects a request missing the Authorization header even with an agent-id header", async () => {
    const outcome = await authenticateRequest(
      new Request("https://worker.example/mcp", { headers: { "x-amethyst-agent-id": "agent-a" } }),
      env,
    );
    expect(outcome.ok).toBe(false);
  });

  it("rejects a request presenting an invalid key for a known agent", async () => {
    const agentId = freshAgentId();
    await mint(agentId);

    const outcome = await authenticateRequest(
      new Request("https://worker.example/mcp", {
        headers: { "x-amethyst-agent-id": agentId, authorization: "Bearer wrong-key" },
      }),
      env,
    );
    expect(outcome.ok).toBe(false);
  });

  it("rejects a request for an agent that never had a key minted", async () => {
    const outcome = await authenticateRequest(
      new Request("https://worker.example/mcp", {
        headers: { "x-amethyst-agent-id": "never-minted-agent", authorization: "Bearer anything" },
      }),
      env,
    );
    expect(outcome.ok).toBe(false);
  });

  it("accepts a request presenting the correct key, resolving to the given agent id", async () => {
    const agentId = freshAgentId();
    const rawKey = await mint(agentId);

    const outcome = await authenticateRequest(
      new Request("https://worker.example/mcp", {
        headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${rawKey}` },
      }),
      env,
    );
    expect(outcome).toEqual({ ok: true, callerAgentId: agentId, tenantId: LEGACY_TENANT_ID });
  });

  it("isolates identical agent labels and keys by validated tenant authority", async () => {
    const agentId = freshAgentId();
    const tenantA = "tenant-a";
    const tenantB = "tenant-b";
    const keyA = await mint(agentId, tenantA);
    const keyB = await mint(agentId, tenantB);

    const authenticate = (tenantId: string, key: string) =>
      authenticateRequest(
        new Request("https://worker.example/mcp", {
          headers: {
            "x-amethyst-agent-id": agentId,
            [AGENT_TENANT_HEADER]: tenantId,
            authorization: `Bearer ${key}`,
          },
        }),
        env,
      );

    expect(await authenticate(tenantA, keyA)).toEqual({
      ok: true,
      callerAgentId: await tenantPrincipalId(tenantA, agentId),
      tenantId: tenantA,
    });
    expect(await authenticate(tenantB, keyB)).toEqual({
      ok: true,
      callerAgentId: await tenantPrincipalId(tenantB, agentId),
      tenantId: tenantB,
    });
    expect(await authenticate(tenantB, keyA)).toMatchObject({ ok: false });
    expect(await authenticate(tenantA, keyB)).toMatchObject({ ok: false });
  });

  it.each([
    ["scheme only", "Bearer"],
    ["scheme with trailing space", "Bearer "],
    ["wrong scheme", "Basic some-key"],
    ["extra word after the key", "Bearer some-key extra"],
    ["tab-separated second word", "Bearer some-key\textra"],
  ])("rejects a malformed Authorization header (%s) without calling the registry", async (_label, header) => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      const outcome = await authenticateRequest(
        new Request("https://worker.example/mcp", {
          headers: { "x-amethyst-agent-id": freshAgentId(), authorization: header },
        }),
        env,
      );
      expect(outcome).toMatchObject({ ok: false });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects a whitespace-only agent id without calling the registry", async () => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      const outcome = await authenticateRequest(
        new Request("https://worker.example/mcp", {
          headers: { "x-amethyst-agent-id": "   ", authorization: "Bearer some-key" },
        }),
        env,
      );
      expect(outcome).toMatchObject({ ok: false });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects an oversized agent id with a tenant header instead of throwing from principal derivation", async () => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      const outcome = await authenticateRequest(
        new Request("https://worker.example/mcp", {
          headers: {
            "x-amethyst-agent-id": "a".repeat(513),
            [AGENT_TENANT_HEADER]: "tenant-a",
            authorization: "Bearer some-key",
          },
        }),
        env,
      );
      expect(outcome).toMatchObject({ ok: false });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["whitespace-only", "   "],
    ["with spaces", "tenant a"],
    ["with slash", "tenant/a"],
    ["oversized", "t".repeat(129)],
  ])("rejects a malformed tenant header (%s) without calling the registry", async (_label, tenantId) => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      const outcome = await authenticateRequest(
        new Request("https://worker.example/mcp", {
          headers: {
            "x-amethyst-agent-id": freshAgentId(),
            [AGENT_TENANT_HEADER]: tenantId,
            authorization: "Bearer some-key",
          },
        }),
        env,
      );
      expect(outcome).toMatchObject({ ok: false });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("distinguishes a missing agent id from a malformed tenant id in the rejection message", async () => {
    const missingAgent = await authenticateRequest(
      new Request("https://worker.example/mcp", { headers: { authorization: "Bearer some-key" } }),
      env,
    );
    expect(missingAgent).toMatchObject({ ok: false });
    if (!missingAgent.ok) expect(missingAgent.message).toContain(AGENT_ID_HEADER);

    const badTenant = await authenticateRequest(
      new Request("https://worker.example/mcp", {
        headers: {
          "x-amethyst-agent-id": freshAgentId(),
          [AGENT_TENANT_HEADER]: "tenant/a",
          authorization: "Bearer some-key",
        },
      }),
      env,
    );
    expect(badTenant).toMatchObject({ ok: false });
    if (!badTenant.ok) expect(badTenant.message).toContain(AGENT_TENANT_HEADER);
  });
});

describe("the Worker's /mcp route (U7 server/auth layer, end-to-end)", () => {
  it("keeps tenant-owned agent documents isolated through the REST boundary", async () => {
    const agentId = freshAgentId();
    const tenantA = `rest-tenant-a-${counter}`;
    const tenantB = `rest-tenant-b-${counter}`;
    const keyA = await mint(agentId, tenantA);
    const keyB = await mint(agentId, tenantB);
    const request = (tenantId: string, apiKey: string, path: string, init?: RequestInit) =>
      worker.fetch(
        new Request(`https://worker.example/api/v1${path}`, {
          ...init,
          headers: {
            "x-amethyst-agent-id": agentId,
            [AGENT_TENANT_HEADER]: tenantId,
            authorization: `Bearer ${apiKey}`,
            ...(init?.body ? { "content-type": "application/json" } : {}),
          },
        }),
        env,
        createExecutionContext(),
      );

    const createdA = await request(tenantA, keyA, "/documents", {
      method: "POST",
      body: JSON.stringify({ title: "Tenant A plan", operationId: "same-operation" }),
    });
    const createdB = await request(tenantB, keyB, "/documents", {
      method: "POST",
      body: JSON.stringify({ title: "Tenant B plan", operationId: "same-operation" }),
    });
    expect(createdA.status).toBe(201);
    expect(createdB.status).toBe(201);
    const docA = (await createdA.json()) as { data: { docId: string } };
    const docB = (await createdB.json()) as { data: { docId: string } };
    expect(docA.data.docId).not.toBe(docB.data.docId);

    expect(await (await request(tenantA, keyA, "/documents")).json()).toMatchObject({
      data: [{ docId: docA.data.docId }],
    });
    expect(await (await request(tenantB, keyB, "/documents")).json()).toMatchObject({
      data: [{ docId: docB.data.docId }],
    });
    expect((await request(tenantB, keyB, `/documents/${docA.data.docId}`)).status).toBe(404);
  });

  it("rejects a request with a missing API key with 401, before touching any content DO", async () => {
    const coordinatorSpy = vi.spyOn(env.DOCUMENT_COORDINATOR_DO, "getByName");
    const sectionSpy = vi.spyOn(env.SECTION_DO, "getByName");
    try {
      const request = new Request("https://worker.example/mcp", { method: "POST" });
      const ctx = createExecutionContext();
      const response = await worker.fetch(request, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body).toMatchObject({ jsonrpc: "2.0", error: { code: -32001 } });
      expect(coordinatorSpy).not.toHaveBeenCalled();
      expect(sectionSpy).not.toHaveBeenCalled();
    } finally {
      coordinatorSpy.mockRestore();
      sectionSpy.mockRestore();
    }
  });

  it("rejects a request with an invalid API key with 401, before touching any content DO", async () => {
    const agentId = freshAgentId();
    await mint(agentId);

    const coordinatorSpy = vi.spyOn(env.DOCUMENT_COORDINATOR_DO, "getByName");
    const sectionSpy = vi.spyOn(env.SECTION_DO, "getByName");
    try {
      const request = new Request("https://worker.example/mcp", {
        method: "POST",
        headers: { "x-amethyst-agent-id": agentId, authorization: "Bearer wrong-key" },
      });
      const ctx = createExecutionContext();
      const response = await worker.fetch(request, env, ctx);
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(401);
      expect(coordinatorSpy).not.toHaveBeenCalled();
      expect(sectionSpy).not.toHaveBeenCalled();
    } finally {
      coordinatorSpy.mockRestore();
      sectionSpy.mockRestore();
    }
  });

  it("the health check at / requires no auth at all", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request("https://worker.example/"), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", environment: "local" });
  });

  describe("out-of-band API-key minting (/admin)", () => {
    it("rejects a mint request without the admin secret", async () => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        new Request("https://worker.example/admin/agents/some-agent/api-key", { method: "POST" }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(response.status).toBe(401);
    });

    it("mints a usable key when the admin secret is correct", async () => {
      const agentId = freshAgentId();
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        operatorRequest(`https://worker.example/admin/agents/${agentId}/api-key`, "POST"),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(201);
      const body = (await response.json()) as { agentId: string; apiKey: string };
      expect(body.agentId).toBe(agentId);

      const outcome = await authenticateRequest(
        new Request("https://worker.example/mcp", {
          headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${body.apiKey}` },
        }),
        env,
      );
      expect(outcome).toEqual({ ok: true, callerAgentId: agentId, tenantId: LEGACY_TENANT_ID });
    });

    it("does not replace a live credential unless rotation is explicit", async () => {
      const agentId = freshAgentId();
      const first = await worker.fetch(
        operatorRequest(`https://worker.example/admin/agents/${agentId}/api-key`, "POST"),
        env,
        createExecutionContext(),
      );
      const firstBody = (await first.json()) as { apiKey: string };

      const duplicate = await worker.fetch(
        operatorRequest(`https://worker.example/admin/agents/${agentId}/api-key`, "POST"),
        env,
        createExecutionContext(),
      );
      expect(duplicate.status).toBe(409);
      expect(
        await authenticateRequest(
          new Request("https://worker.example/mcp", {
            headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${firstBody.apiKey}` },
          }),
          env,
        ),
      ).toMatchObject({ ok: true });

      const rotated = await worker.fetch(
        operatorRequest(
          `https://worker.example/admin/agents/${agentId}/api-key`,
          "PUT",
          "compromise response",
        ),
        env,
        createExecutionContext(),
      );
      expect(rotated.status).toBe(200);
      const rotatedBody = (await rotated.json()) as { apiKey: string };
      expect(
        await authenticateRequest(
          new Request("https://worker.example/mcp", {
            headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${firstBody.apiKey}` },
          }),
          env,
        ),
      ).toMatchObject({ ok: false });
      expect(
        await authenticateRequest(
          new Request("https://worker.example/mcp", {
            headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${rotatedBody.apiKey}` },
          }),
          env,
        ),
      ).toMatchObject({ ok: true });
    });

    it("requires an operator identity and reason", async () => {
      const noActor = new Request("https://worker.example/admin/agents/agent-a/api-key", {
        method: "POST",
        headers: { "x-amethyst-admin-secret": env.ADMIN_SECRET },
        body: JSON.stringify({ reason: "onboarding" }),
      });
      expect((await worker.fetch(noActor, env, createExecutionContext())).status).toBe(400);
      expect(
        (
          await worker.fetch(
            operatorRequest("https://worker.example/admin/agents/agent-a/api-key", "POST", ""),
            env,
            createExecutionContext(),
          )
        ).status,
      ).toBe(400);
    });

    it("blocks operator mint and rotation while preserving revocation", async () => {
      const agentId = `operator-shutdown-${crypto.randomUUID()}`;
      const url = `https://worker.example/admin/agents/${agentId}/api-key`;
      expect((await worker.fetch(operatorRequest(url, "POST"), env, createExecutionContext())).status).toBe(
        201,
      );
      const disabledEnv = { ...env, MINTING_ENABLED: "false" as const };
      const rotate = await worker.fetch(operatorRequest(url, "PUT"), disabledEnv, createExecutionContext());
      expect(rotate.status).toBe(503);
      expect(await rotate.json()).toMatchObject({
        error: { code: "service_unavailable", retryable: true },
      });
      expect(
        (await worker.fetch(operatorRequest(url, "DELETE"), disabledEnv, createExecutionContext())).status,
      ).toBe(200);
    });

    it("reports missing operator configuration safely", async () => {
      expect(validateConfiguration({ ...env, ADMIN_SECRET: "" })).toContainEqual({
        field: "ADMIN_SECRET",
        message: "Required operator secret is not configured.",
      });
      const response = await worker.fetch(
        operatorRequest("https://worker.example/admin/agents/agent-a/api-key", "POST"),
        { ...env, ADMIN_SECRET: "" },
        createExecutionContext(),
      );
      expect(response.status).toBe(503);
      expect(JSON.stringify(await response.json())).not.toContain(env.ADMIN_SECRET);

      const health = await worker.fetch(
        new Request("https://worker.example/"),
        { ...env, ADMIN_SECRET: "" },
        createExecutionContext(),
      );
      expect(health.status).toBe(503);
      expect(await health.json()).toMatchObject({
        status: "configuration_error",
        problems: [{ field: "ADMIN_SECRET" }],
      });

      const registrySpy = vi.spyOn(env.REGISTRY_DO, "getByName");
      try {
        const mcp = await worker.fetch(
          new Request("https://worker.example/mcp", { method: "POST" }),
          { ...env, ADMIN_SECRET: "" },
          createExecutionContext(),
        );
        expect(mcp.status).toBe(503);
        expect(await mcp.json()).toMatchObject({ error: { code: "configuration_error" } });
        expect(registrySpy).not.toHaveBeenCalled();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it("rejects oversized requests before registry mutation", async () => {
      const registrySpy = vi.spyOn(env.REGISTRY_DO, "getByName");
      try {
        const request = operatorRequest("https://worker.example/admin/agents/agent-a/api-key", "POST");
        request.headers.set("content-length", String(Number(env.MAX_REQUEST_BYTES) + 1));
        const response = await worker.fetch(request, env, createExecutionContext());
        expect(response.status).toBe(413);
        expect(registrySpy).not.toHaveBeenCalled();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it.each([
      ["absent", undefined],
      ["understated", "1"],
    ])("measures actual body bytes when Content-Length is %s", async (_label, contentLength) => {
      const registrySpy = vi.spyOn(env.REGISTRY_DO, "getByName");
      try {
        const request = operatorRequest(
          "https://worker.example/admin/agents/agent-a/api-key",
          "POST",
          "this reason is larger than the configured request budget",
        );
        if (contentLength === undefined) request.headers.delete("content-length");
        else request.headers.set("content-length", contentLength);

        const response = await worker.fetch(
          request,
          { ...env, MAX_REQUEST_BYTES: "32" },
          createExecutionContext(),
        );
        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({ error: { code: "request_too_large" } });
        expect(registrySpy).not.toHaveBeenCalled();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it.each([
      ["absent", undefined],
      ["understated", "1"],
    ])("measures actual Better Auth body bytes when Content-Length is %s", async (_label, contentLength) => {
      const request = new Request("https://worker.example/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.amethyst.test",
          "cf-connecting-ip": "203.0.113.80",
        },
        body: JSON.stringify({
          email: "oversized@amethyst.test",
          password: "x".repeat(128),
        }),
      });
      if (contentLength === undefined) request.headers.delete("content-length");
      else request.headers.set("content-length", contentLength);

      const response = await worker.fetch(
        request,
        { ...env, MAX_REQUEST_BYTES: "32" },
        createExecutionContext(),
      );

      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: { code: "request_too_large" } });
    });

    it("fails closed on invalid budget configuration before MCP authentication", async () => {
      const registrySpy = vi.spyOn(env.REGISTRY_DO, "getByName");
      try {
        const response = await worker.fetch(
          new Request("https://worker.example/mcp", { method: "POST" }),
          { ...env, MAX_REQUEST_BYTES: "not-a-number" },
          createExecutionContext(),
        );
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: { code: "configuration_error" } });
        expect(registrySpy).not.toHaveBeenCalled();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it("fails closed when AMETHYST_ENV is not an exact supported value", async () => {
      const response = await worker.fetch(
        new Request("https://worker.example/mcp", { method: "POST" }),
        { ...env, AMETHYST_ENV: "prod" as "production" },
        createExecutionContext(),
      );
      expect(response.status).toBe(503);
      expect(validateConfiguration({ ...env, AMETHYST_ENV: "prod" as "production" })).toContainEqual({
        field: "AMETHYST_ENV",
        message: 'Must be exactly one of "local", "staging", or "production".',
      });
    });

    it.each(["WRITE_ENABLED", "MINTING_ENABLED", "REALTIME_ENABLED"] as const)(
      "fails closed when %s is not an exact boolean",
      async (field) => {
        const invalid = { ...env, [field]: "yes" } as Env;
        const response = await worker.fetch(
          new Request("https://worker.example/mcp", { method: "POST" }),
          invalid,
          createExecutionContext(),
        );
        expect(response.status).toBe(503);
        expect(validateConfiguration(invalid)).toContainEqual({
          field,
          message: 'Must be exactly "true" or "false".',
        });
      },
    );

    it.each(["GET", "POST", "PUT", "DELETE", "PATCH"])(
      "returns a stable 400 for malformed percent encoding on %s",
      async (method) => {
        const response = await worker.fetch(
          new Request("https://worker.example/admin/agents/%ZZ/api-key", { method }),
          env,
          createExecutionContext(),
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "malformed_path_encoding" } });
      },
    );

    it("validates audit pagination before registry access", async () => {
      const registrySpy = vi.spyOn(env.REGISTRY_DO, "getByName");
      try {
        const response = await worker.fetch(
          new Request("https://worker.example/admin/audit/credentials?limit=101", {
            headers: {
              "x-amethyst-admin-secret": env.ADMIN_SECRET,
              "x-amethyst-operator-id": "test-operator",
            },
          }),
          env,
          createExecutionContext(),
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "invalid_pagination" } });
        expect(registrySpy).not.toHaveBeenCalled();
      } finally {
        registrySpy.mockRestore();
      }
    });

    it("registers and exports beta exercises only through the operator plane", async () => {
      const documentId = `beta-${crypto.randomUUID()}`;
      await env.DOCUMENT_COORDINATOR_DO.getByName(documentId).initializeDocument("Private beta", "lead");
      await env.REGISTRY_DO.getByName("global").registerDocument(documentId, "Private beta", "lead");
      const payload = {
        exerciseId: `exercise-${crypto.randomUUID()}`,
        tenantId: LEGACY_TENANT_ID,
        documentId,
        leadId: "lead",
        startedAt: "2026-07-19T20:00:00.000Z",
      };
      const unauthorized = await worker.fetch(
        new Request("https://worker.example/admin/beta/exercises", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
        env,
        createExecutionContext(),
      );
      expect(unauthorized.status).toBe(401);

      const headers = {
        "content-type": "application/json",
        "x-amethyst-admin-secret": env.ADMIN_SECRET,
        "x-amethyst-operator-id": "beta-facilitator",
      };
      const registered = await worker.fetch(
        new Request("https://worker.example/admin/beta/exercises", {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        }),
        env,
        createExecutionContext(),
      );
      expect(registered.status).toBe(201);
      expect(registered.headers.get("cache-control")).toBe("no-store");
      expect(await registered.json()).toMatchObject({
        exercise: {
          ...payload,
          events: [],
          registeredBy: "beta-facilitator",
          technicalActivationCandidate: false,
        },
      });

      const exported = await worker.fetch(
        new Request(`https://worker.example/admin/beta/exercises/${payload.exerciseId}`, { headers }),
        env,
        createExecutionContext(),
      );
      expect(exported.status).toBe(200);
      expect(exported.headers.get("cache-control")).toBe("no-store");
      expect(await exported.json()).toMatchObject({ exercise: { exerciseId: payload.exerciseId } });

      const unauthorizedDelete = await worker.fetch(
        new Request(`https://worker.example/admin/beta/exercises/${payload.exerciseId}`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "partner retention decision" }),
        }),
        env,
        createExecutionContext(),
      );
      expect(unauthorizedDelete.status).toBe(401);
      const missingReason = await worker.fetch(
        new Request(`https://worker.example/admin/beta/exercises/${payload.exerciseId}`, {
          method: "DELETE",
          headers,
          body: JSON.stringify({}),
        }),
        env,
        createExecutionContext(),
      );
      expect(missingReason.status).toBe(400);
      expect(await missingReason.json()).toMatchObject({ error: { code: "invalid_deletion_reason" } });
      const deleted = await worker.fetch(
        new Request(`https://worker.example/admin/beta/exercises/${payload.exerciseId}`, {
          method: "DELETE",
          headers,
          body: JSON.stringify({ reason: "partner retention decision" }),
        }),
        env,
        createExecutionContext(),
      );
      expect(deleted.status).toBe(204);
      expect(deleted.headers.get("cache-control")).toBe("no-store");
      const replayed = await worker.fetch(
        new Request(`https://worker.example/admin/beta/exercises/${payload.exerciseId}`, {
          method: "DELETE",
          headers,
          body: JSON.stringify({ reason: "retry after lost response" }),
        }),
        env,
        createExecutionContext(),
      );
      expect(replayed.status).toBe(204);
    });
  });
});
