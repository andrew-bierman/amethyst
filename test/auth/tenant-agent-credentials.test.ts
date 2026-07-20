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
  return login.headers;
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
});
