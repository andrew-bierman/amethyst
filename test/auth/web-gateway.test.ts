import { env } from "cloudflare:test";
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import { createHumanAuthGateway } from "../../apps/web/src/server/human-auth-gateway.server.ts";
import invitationQuotaMigration from "../../migrations/0003_invitation_quota.sql?raw";
import { createAmethystAuth } from "../../src/auth/better-auth.ts";
import { applySqlMigration } from "../support/sql-migration.ts";

const TEST_SECRET = "amethyst-web-gateway-test-secret-at-least-32-characters";
const APP_ORIGIN = "https://app.amethyst.test";

describe("web Better Auth service gateway", () => {
  it("carries a verified human session through the public auth contract", async () => {
    const messages: Array<{ token: string }> = [];
    const invitations: Array<{ id: string; email: string }> = [];
    const auth = createAmethystAuth({
      database: env.AUTH_DB!,
      secret: TEST_SECRET,
      baseURL: "https://api.amethyst.test",
      applicationOrigin: APP_ORIGIN,
      betaOwnerEmails: ["lead@amethyst.test"],
      sendVerificationEmail: async ({ token }) => {
        messages.push({ token });
      },
      sendOrganizationInvitation: async ({ id, email }) => {
        invitations.push({ id, email });
      },
    });
    await (await getMigrations(auth.options)).runMigrations();
    await applySqlMigration(env.AUTH_DB!, invitationQuotaMigration);
    const gateway = createHumanAuthGateway({
      apiOrigin: "https://api.amethyst.test",
      fetch: (request) => auth.handler(request),
    });
    const context = { origin: APP_ORIGIN, clientIp: "203.0.113.20" };

    await gateway.request({
      endpoint: "/sign-up/email",
      method: "POST",
      requestContext: context,
      body: {
        name: "Engineering Lead",
        email: "lead@amethyst.test",
        password: "correct-horse-battery-staple",
      },
    });
    expect(messages).toHaveLength(1);

    await gateway.request({
      endpoint: "/verify-email",
      method: "GET",
      query: new URLSearchParams({ token: messages[0]!.token }),
      requestContext: context,
    });
    const signIn = await gateway.request({
      endpoint: "/sign-in/email",
      method: "POST",
      requestContext: context,
      body: { email: "lead@amethyst.test", password: "correct-horse-battery-staple" },
    });
    expect(signIn.setCookies.join("; ")).toContain("better-auth.session_token=");
    expect(signIn.setCookies.join("; ")).toContain("HttpOnly");
    const sessionCookie = signIn.setCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");

    const organization = await gateway.request({
      endpoint: "/organization/create",
      method: "POST",
      requestContext: { ...context, cookie: sessionCookie },
      body: { name: "Architecture Guild", slug: "architecture-guild" },
    });
    expect(organization.data).toMatchObject({ name: "Architecture Guild", slug: "architecture-guild" });
    const organizationId = (organization.data as { id: string }).id;

    await gateway.request({
      endpoint: "/organization/invite-member",
      method: "POST",
      requestContext: { ...context, cookie: sessionCookie },
      body: { organizationId, email: "member@amethyst.test", role: "member" },
    });
    expect(invitations).toEqual([{ id: expect.any(String), email: "member@amethyst.test" }]);

    await gateway.request({
      endpoint: "/sign-up/email",
      method: "POST",
      requestContext: context,
      body: {
        name: "Invited Engineer",
        email: "member@amethyst.test",
        password: "correct-horse-battery-staple",
      },
    });
    await gateway.request({
      endpoint: "/verify-email",
      method: "GET",
      query: new URLSearchParams({ token: messages.at(-1)!.token }),
      requestContext: context,
    });
    const memberSignIn = await gateway.request({
      endpoint: "/sign-in/email",
      method: "POST",
      requestContext: context,
      body: { email: "member@amethyst.test", password: "correct-horse-battery-staple" },
    });
    const memberCookie = memberSignIn.setCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");
    await gateway.request({
      endpoint: "/organization/accept-invitation",
      method: "POST",
      requestContext: { ...context, cookie: memberCookie },
      body: { invitationId: invitations[0]!.id },
    });
    await gateway.request({
      endpoint: "/organization/set-active",
      method: "POST",
      requestContext: { ...context, cookie: memberCookie },
      body: { organizationId },
    });
    const memberSession = await gateway.request({
      endpoint: "/get-session",
      method: "GET",
      requestContext: { ...context, cookie: memberCookie },
    });
    expect(memberSession.data).toMatchObject({ session: { activeOrganizationId: organizationId } });

    const session = await gateway.request({
      endpoint: "/get-session",
      method: "GET",
      requestContext: { ...context, cookie: sessionCookie },
    });
    expect(session.data).toMatchObject({
      user: { email: "lead@amethyst.test" },
      session: { activeOrganizationId: expect.any(String) },
    });

    const signOut = await gateway.request({
      endpoint: "/sign-out",
      method: "POST",
      requestContext: { ...context, cookie: sessionCookie },
    });
    expect(signOut.setCookies.some((cookie) => cookie.includes("Max-Age=0"))).toBe(true);
  });
});
