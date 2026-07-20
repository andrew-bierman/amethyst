import { createExecutionContext, env } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization, testUtils } from "better-auth/plugins";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantAccessControl, tenantRoles } from "../../src/auth/permissions.ts";
import worker from "../../src/index.ts";

const testAuth = betterAuth({
  database: env.AUTH_DB!,
  secret: env.BETTER_AUTH_SECRET!,
  baseURL: env.BETTER_AUTH_URL!,
  plugins: [organization({ ac: tenantAccessControl, roles: tenantRoles }), testUtils()],
});

beforeAll(async () => {
  await (await getMigrations(testAuth.options)).runMigrations();
});

describe("human tenant sessions", () => {
  it("uses current organization membership as the REST tenant authority", async () => {
    const context = await testAuth.$context;
    const user = await context.test.saveUser(
      context.test.createUser({ email: "tenant-member@amethyst.test" }),
    );
    const organization = await context.test.saveOrganization?.(
      context.test.createOrganization?.({ name: "Amethyst Test Tenant", slug: "amethyst-test-tenant" }) ?? {},
    );
    const organizationId = String(organization?.id);
    await context.test.addMember?.({ userId: user.id, organizationId, role: "member" });

    const login = await context.test.login({ userId: user.id });
    await env
      .AUTH_DB!.prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?')
      .bind(organizationId, login.session.id)
      .run();

    const headers = new Headers(login.headers);
    headers.set("content-type", "application/json");
    headers.set("origin", "https://amethyst.test");
    const created = await worker.fetch(
      new Request("https://amethyst.test/api/v1/documents", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Tenant PRD", operationId: "human-tenant-create" }),
      }),
      env,
      createExecutionContext(),
    );

    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { data: { docId: string; title: string } };
    expect(createdBody).toMatchObject({ data: { title: "Tenant PRD" } });

    const invitation = await worker.fetch(
      new Request(`https://amethyst.test/api/v1/documents/${createdBody.data.docId}/browser-invites`, {
        method: "POST",
        headers,
        body: JSON.stringify({ principalId: "product-lead", role: "viewer", expiresInSeconds: 300 }),
      }),
      env,
      createExecutionContext(),
    );
    expect(invitation.status).toBe(201);
    const invitationBody = (await invitation.json()) as { data: { inviteToken: string } };
    const exchange = await worker.fetch(
      new Request("https://amethyst.test/api/v1/browser/invites/exchange", {
        method: "POST",
        headers: { origin: "https://amethyst.test", "content-type": "application/json" },
        body: JSON.stringify({ inviteToken: invitationBody.data.inviteToken }),
      }),
      env,
      createExecutionContext(),
    );
    expect(exchange.status).toBe(201);
    const browserCookie = exchange.headers.get("set-cookie")?.split(";", 1)[0];
    const browserRead = await worker.fetch(
      new Request(`https://amethyst.test/api/v1/documents/${createdBody.data.docId}`, {
        headers: { cookie: browserCookie ?? "" },
      }),
      env,
      createExecutionContext(),
    );
    expect(browserRead.status).toBe(200);

    await env
      .AUTH_DB!.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?')
      .bind(organizationId, user.id)
      .run();
    const afterRemoval = await worker.fetch(
      new Request("https://amethyst.test/api/v1/documents", { headers: login.headers }),
      env,
      createExecutionContext(),
    );

    expect(afterRemoval.status).toBe(403);
    expect(await afterRemoval.json()).toMatchObject({ error: { code: "tenant_required" } });
  });

  it("rejects an expired Better Auth session before document routing", async () => {
    const context = await testAuth.$context;
    const user = await context.test.saveUser(
      context.test.createUser({ email: "expired-session@amethyst.test" }),
    );
    const organization = await context.test.saveOrganization?.(
      context.test.createOrganization?.({ name: "Expired Session Tenant", slug: "expired-session-tenant" }) ??
        {},
    );
    const organizationId = String(organization?.id);
    await context.test.addMember?.({ userId: user.id, organizationId, role: "member" });
    const login = await context.test.login({ userId: user.id });
    await env
      .AUTH_DB!.prepare('UPDATE "session" SET "activeOrganizationId" = ?, "expiresAt" = ? WHERE "id" = ?')
      .bind(organizationId, Date.now() - 1_000, login.session.id)
      .run();

    const response = await worker.fetch(
      new Request("https://amethyst.test/api/v1/documents", { headers: login.headers }),
      env,
      createExecutionContext(),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
  });
});
