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
    expect(await created.json()).toMatchObject({ data: { title: "Tenant PRD" } });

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
});
