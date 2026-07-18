import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../../src/index.ts";
import { authenticateRequest } from "../../src/mcp/auth.ts";

let counter = 0;

/** A fresh agent id per test, so tests never share a registry credential. */
function freshAgentId(): string {
  counter += 1;
  return `auth-test-agent-${counter}`;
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
    await env.REGISTRY_DO.getByName("global").mintApiKey(agentId);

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
    const rawKey = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId);

    const outcome = await authenticateRequest(
      new Request("https://worker.example/mcp", {
        headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${rawKey}` },
      }),
      env,
    );
    expect(outcome).toEqual({ ok: true, callerAgentId: agentId });
  });
});

describe("the Worker's /mcp route (U7 server/auth layer, end-to-end)", () => {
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
    await env.REGISTRY_DO.getByName("global").mintApiKey(agentId);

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
    expect(await response.json()).toEqual({ status: "ok" });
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
        new Request(`https://worker.example/admin/agents/${agentId}/api-key`, {
          method: "POST",
          headers: { "x-amethyst-admin-secret": env.ADMIN_SECRET },
        }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);

      expect(response.status).toBe(200);
      const body = (await response.json()) as { agentId: string; apiKey: string };
      expect(body.agentId).toBe(agentId);

      const outcome = await authenticateRequest(
        new Request("https://worker.example/mcp", {
          headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${body.apiKey}` },
        }),
        env,
      );
      expect(outcome).toEqual({ ok: true, callerAgentId: agentId });
    });
  });
});
