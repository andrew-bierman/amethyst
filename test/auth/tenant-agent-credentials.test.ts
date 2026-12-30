import { createExecutionContext, env } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization, testUtils } from "better-auth/plugins";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantAccessControl, tenantRoles } from "../../src/auth/permissions.ts";
import worker from "../../src/index.ts";
import { AGENT_TENANT_HEADER, authenticateRequest } from "../../src/mcp/auth.ts";

const testAuth = betterAuth({
  database: env.AUTH_DB!,
  secret: env.BETTER_AUTH_SECRET!,
  baseURL: env.BETTER_AUTH_URL!,
  plugins: [organization({ ac: tenantAccessControl, roles: tenantRoles }), testUtils()],
});

beforeAll(async () => {
  await (await getMigrations(testAuth.options)).runMigrations();
});

async function tenantSession(role: "owner" | "admin" | "member", organizationId: string) {
  return (await tenantMember(role, organizationId)).headers;
}

async function tenantMember(role: "owner" | "admin" | "member", organizationId: string) {
  const context = await testAuth.$context;
  const user = await context.test.saveUser(
    context.test.createUser({ email: `${role}-${crypto.randomUUID()}@amethyst.test` }),
  );
  await context.test.addMember?.({ userId: user.id, organizationId, role });
  const login = await context.test.login({ userId: user.id });
  await env
    .AUTH_DB!.prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?')
    .bind(organizationId, login.session.id)
    .run();
  return { headers: login.headers, userId: user.id };
}

function apiRequest(path: string, init: { method?: string; headers: HeadersInit; body?: unknown }) {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) {
    headers.set("origin", "https://amethyst.test");
    headers.set("content-type", "application/json");
  }
  return worker.fetch(
    new Request(`https://amethyst.test/api/v1${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    env,
    createExecutionContext(),
  );
}

function credentialRequest(agentId: string, method: "POST" | "PUT" | "DELETE", headers: Headers) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("origin", "https://amethyst.test");
  requestHeaders.set("content-type", "application/json");
  return worker.fetch(
    new Request(`https://amethyst.test/api/v1/tenant/agents/${agentId}/api-key`, {
      method,
      headers: requestHeaders,
      body: JSON.stringify({ reason: "beta agent lifecycle" }),
    }),
    env,
    createExecutionContext(),
  );
}

describe("tenant agent credential administration", () => {
  it("blocks mint and rotation while preserving credential revocation", async () => {
    const context = await testAuth.$context;
    const organization = await context.test.saveOrganization?.(
      context.test.createOrganization?.({ name: "Credential Shutdown Tenant" }) ?? {},
    );
    const tenantId = String(organization?.id);
    const owner = await tenantSession("owner", tenantId);
    const agentId = `shutdown-agent-${crypto.randomUUID()}`;

    expect((await credentialRequest(agentId, "POST", owner)).status).toBe(201);
    const disabledEnv = { ...env, MINTING_ENABLED: "false" as const };
    const disabledRequest = (method: "POST" | "PUT" | "DELETE") => {
      const headers = new Headers(owner);
      headers.set("origin", "https://amethyst.test");
      headers.set("content-type", "application/json");
      return worker.fetch(
        new Request(`https://amethyst.test/api/v1/tenant/agents/${agentId}/api-key`, {
          method,
          headers,
          body: JSON.stringify({ reason: "emergency credential shutdown" }),
        }),
        disabledEnv,
        createExecutionContext(),
      );
    };

    const rotate = await disabledRequest("PUT");
    expect(rotate.status).toBe(503);
    expect(await rotate.json()).toMatchObject({
      error: { code: "service_unavailable", retryable: true },
    });
    expect((await disabledRequest("DELETE")).status).toBe(200);
  });

  it("allows owners/admins, denies members, and returns a tenant-bound key", async () => {
    const context = await testAuth.$context;
    const organization = await context.test.saveOrganization?.(
      context.test.createOrganization?.({ name: "Credential Tenant" }) ?? {},
    );
    const tenantId = String(organization?.id);
    const owner = await tenantSession("owner", tenantId);
    const admin = await tenantSession("admin", tenantId);
    const member = await tenantSession("member", tenantId);
    const agentId = `planning-agent-${crypto.randomUUID()}`;

    const memberAttempt = await credentialRequest(agentId, "POST", member);
    expect(memberAttempt.status).toBe(403);

    const minted = await credentialRequest(agentId, "POST", owner);
    expect(minted.status).toBe(201);
    expect(minted.headers.get("cache-control")).toBe("no-store");
    const mintBody = (await minted.json()) as { data: { apiKey: string; tenantId: string } };
    expect(mintBody.data.tenantId).toBe(tenantId);
    expect(
      await authenticateRequest(
        new Request("https://amethyst.test/mcp", {
          headers: {
            "x-amethyst-agent-id": agentId,
            [AGENT_TENANT_HEADER]: tenantId,
            authorization: `Bearer ${mintBody.data.apiKey}`,
          },
        }),
        env,
      ),
    ).toMatchObject({ ok: true, tenantId });

    const rotated = await credentialRequest(agentId, "PUT", admin);
    expect(rotated.status).toBe(200);
    const revoked = await credentialRequest(agentId, "DELETE", owner);
    expect(revoked.status).toBe(200);
  });

  it("never lets an agent key resolve to a person in the organization", async () => {
    const context = await testAuth.$context;
    const organization = await context.test.saveOrganization?.(
      context.test.createOrganization?.({ name: "Identity Namespace Tenant" }) ?? {},
    );
    const tenantId = String(organization?.id);
    const admin = await tenantMember("admin", tenantId);
    const person = await tenantMember("member", tenantId);

    const created = await apiRequest("/documents", {
      method: "POST",
      headers: person.headers,
      body: { title: "Private notes", operationId: `op-${crypto.randomUUID()}` },
    });
    expect(created.status).toBe(201);
    const { data: document } = (await created.json()) as { data: { docId: string } };

    // Issuance is refused for a label that names a person.
    for (const method of ["POST", "PUT"] as const) {
      const attempt = await credentialRequest(person.userId, method, admin.headers);
      expect(attempt.status).toBe(400);
      expect(await attempt.json()).toMatchObject({ error: { code: "invalid_request" } });
    }

    // A key stored under such a label by any other route is still refused.
    const stored = await env.REGISTRY_DO.getByName("global").mintApiKey(
      person.userId,
      "test-seed",
      "simulate a stored credential",
      tenantId,
    );
    if (!stored.ok) throw new Error("expected the registry to store the seeded credential");
    const agentHeaders = {
      "x-amethyst-agent-id": person.userId,
      [AGENT_TENANT_HEADER]: tenantId,
      authorization: `Bearer ${stored.apiKey}`,
    };
    expect(
      await authenticateRequest(new Request("https://amethyst.test/mcp", { headers: agentHeaders }), env),
    ).toMatchObject({ ok: false });
    expect((await apiRequest("/documents", { headers: agentHeaders })).status).toBe(401);
    expect(
      (await apiRequest(`/documents/${document.docId}/markdown`, { headers: agentHeaders })).status,
    ).toBe(401);

    // The reserved label can still be revoked, so a stored key can be cleaned up.
    expect((await credentialRequest(person.userId, "DELETE", admin.headers)).status).toBe(200);
  });

  it("refuses to issue a key for a server-managed browser identity", async () => {
    const context = await testAuth.$context;
    const organization = await context.test.saveOrganization?.(
      context.test.createOrganization?.({ name: "Browser Namespace Tenant" }) ?? {},
    );
    const owner = await tenantSession("owner", String(organization?.id));

    expect((await credentialRequest("browser:invite-id", "POST", owner)).status).toBe(400);
  });
});
