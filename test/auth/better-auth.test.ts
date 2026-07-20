import { env } from "cloudflare:test";
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import invitationQuotaMigration from "../../migrations/0003_invitation_quota.sql?raw";
import { createAmethystAuth } from "../../src/auth/better-auth.ts";
import { applySqlMigration } from "../support/sql-migration.ts";

const TEST_SECRET = "amethyst-test-secret-is-at-least-32-characters";

describe("Amethyst Better Auth configuration", () => {
  it("rejects secrets that cannot safely sign sessions", () => {
    expect(() => createAmethystAuth({ database: env.AUTH_DB!, secret: "too-short" })).toThrow(
      "at least 32 characters",
    );
  });

  it("rejects an application URL that is not an origin", () => {
    expect(() =>
      createAmethystAuth({
        database: env.AUTH_DB!,
        secret: TEST_SECRET,
        applicationOrigin: "https://app.amethyst.test/untrusted-path",
      }),
    ).toThrow("must be an origin");
  });

  it("generates and applies the D1 schema for users, sessions, and organizations", async () => {
    const auth = createAmethystAuth({
      database: env.AUTH_DB!,
      secret: TEST_SECRET,
      baseURL: "https://amethyst.test",
      applicationOrigin: "https://app.amethyst.test",
    });
    const migrations = await getMigrations(auth.options);
    const sql = await migrations.compileMigrations();

    expect(sql).toContain('create table "user"');
    expect(sql).toContain('create table "session"');
    expect(sql).toContain('create table "organization"');
    expect(sql).toContain('create table "member"');
    expect(sql).toContain('create table "invitation"');
    expect(sql).toContain('create table "rateLimit"');

    await migrations.runMigrations();

    const tables = await env
      .AUTH_DB!.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>();
    const names = tables.results.map(({ name }) => name);
    expect(names).toEqual(
      expect.arrayContaining([
        "account",
        "invitation",
        "member",
        "organization",
        "rateLimit",
        "session",
        "user",
        "verification",
      ]),
    );
  });

  it("enforces sign-in throttles through D1 rather than isolate memory", async () => {
    const auth = createAmethystAuth({
      database: env.AUTH_DB!,
      secret: TEST_SECRET,
      baseURL: "https://amethyst.test",
      applicationOrigin: "https://app.amethyst.test",
      betaOwnerEmails: ["rate-limited@amethyst.test"],
      sendVerificationEmail: async () => undefined,
    });
    await (await getMigrations(auth.options)).runMigrations();

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await auth.handler(
        new Request("https://amethyst.test/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.amethyst.test",
            "cf-connecting-ip": "192.0.2.42",
          },
          body: JSON.stringify({
            email: "rate-limited@amethyst.test",
            password: "incorrect-password",
          }),
        }),
      );
      statuses.push(response.status);
    }

    expect(statuses).toEqual([401, 401, 401, 429]);
    expect(
      await env.AUTH_DB!.prepare('SELECT COUNT(*) AS count FROM "rateLimit"').first<{ count: number }>(),
    ).toEqual({ count: 1 });
  });

  it("gates verified signup and tenant creation to private-beta owners", async () => {
    const verificationMessages: Array<{ email: string; url: string }> = [];
    const invitations: Array<{ id: string; email: string }> = [];
    const auth = createAmethystAuth({
      database: env.AUTH_DB!,
      secret: TEST_SECRET,
      baseURL: "https://amethyst.test",
      applicationOrigin: "https://app.amethyst.test",
      betaOwnerEmails: ["OWNER@amethyst.test"],
      sendVerificationEmail: async ({ user, url }) => {
        verificationMessages.push({ email: user.email, url });
      },
      sendOrganizationInvitation: async ({ id, email }) => {
        invitations.push({ id, email });
      },
    });
    await (await getMigrations(auth.options)).runMigrations();
    await applySqlMigration(env.AUTH_DB!, invitationQuotaMigration);

    const signUp = (email: string, origin = "https://app.amethyst.test", clientIp = "192.0.2.10") =>
      auth.handler(
        new Request("https://amethyst.test/api/auth/sign-up/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin, "cf-connecting-ip": clientIp },
          body: JSON.stringify({ name: "Beta User", email, password: "correct-horse-battery-staple" }),
        }),
      );

    const hostileOrigin = await signUp("owner@amethyst.test", "https://hostile.test", "192.0.2.11");
    expect(hostileOrigin.status).toBe(403);

    const outsider = await signUp("outsider@amethyst.test", undefined, "192.0.2.12");
    expect(outsider.status).toBe(400);

    const owner = await signUp("owner@amethyst.test", undefined, "192.0.2.13");
    expect(owner.status).toBe(200);
    expect(await owner.json()).toMatchObject({ token: null, user: { emailVerified: false } });
    expect(verificationMessages).toEqual([
      { email: "owner@amethyst.test", url: expect.stringContaining("/api/auth/verify-email?token=") },
    ]);

    const beforeVerification = await auth.handler(
      new Request("https://amethyst.test/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.amethyst.test" },
        body: JSON.stringify({ email: "owner@amethyst.test", password: "correct-horse-battery-staple" }),
      }),
    );
    expect(beforeVerification.status).toBe(403);

    const verification = await auth.handler(new Request(verificationMessages[0]!.url));
    expect(verification.status).toBe(302);

    const signIn = await auth.handler(
      new Request("https://amethyst.test/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.amethyst.test" },
        body: JSON.stringify({ email: "owner@amethyst.test", password: "correct-horse-battery-staple" }),
      }),
    );
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.get("set-cookie")?.split(";", 1)[0];
    expect(cookie).toBeTruthy();

    const organization = await auth.handler(
      new Request("https://amethyst.test/api/auth/organization/create", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookie ?? "",
          origin: "https://app.amethyst.test",
        },
        body: JSON.stringify({ name: "Amethyst Beta", slug: "amethyst-beta" }),
      }),
    );
    expect(organization.status).toBe(200);
    const organizationBody = (await organization.json()) as { id: string };

    const secondOrganization = await auth.handler(
      new Request("https://amethyst.test/api/auth/organization/create", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookie ?? "",
          origin: "https://app.amethyst.test",
        },
        body: JSON.stringify({ name: "Second Tenant", slug: "second-tenant" }),
      }),
    );
    expect(secondOrganization.status).toBe(403);

    const hostileInvitation = await auth.handler(
      new Request("https://amethyst.test/api/auth/organization/invite-member", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookie ?? "",
          origin: "https://hostile.example",
        },
        body: JSON.stringify({
          email: "blocked@amethyst.test",
          role: "member",
          organizationId: organizationBody.id,
        }),
      }),
    );
    expect(hostileInvitation.status).toBe(403);
    expect(
      await env.AUTH_DB!.prepare('SELECT count(*) AS count FROM "invitationQuota"').first<{
        count: number;
      }>(),
    ).toEqual({ count: 0 });

    const invitation = await auth.handler(
      new Request("https://amethyst.test/api/auth/organization/invite-member", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookie ?? "",
          origin: "https://app.amethyst.test",
        },
        body: JSON.stringify({
          email: "member@amethyst.test",
          role: "member",
          organizationId: organizationBody.id,
        }),
      }),
    );
    expect(invitation.status).toBe(200);
    expect(invitations).toEqual([{ id: expect.any(String), email: "member@amethyst.test" }]);
    expect(
      await env
        .AUTH_DB!.prepare('SELECT count(*) AS count FROM "invitationQuota" WHERE "organizationId" = ?')
        .bind(organizationBody.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 4 });

    const invitedMember = await signUp("member@amethyst.test", undefined, "192.0.2.14");
    expect(invitedMember.status).toBe(200);
    expect(verificationMessages.at(-1)?.email).toBe("member@amethyst.test");

    const memberVerification = await auth.handler(new Request(verificationMessages.at(-1)!.url));
    expect(memberVerification.status).toBe(302);
    const memberSignIn = await auth.handler(
      new Request("https://amethyst.test/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.amethyst.test" },
        body: JSON.stringify({
          email: "member@amethyst.test",
          password: "correct-horse-battery-staple",
        }),
      }),
    );
    expect(memberSignIn.status).toBe(200);
    const memberCookie = memberSignIn.headers.get("set-cookie")?.split(";", 1)[0];

    const acceptInvitation = await auth.handler(
      new Request("https://amethyst.test/api/auth/organization/accept-invitation", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: memberCookie ?? "",
          origin: "https://app.amethyst.test",
        },
        body: JSON.stringify({ invitationId: invitations[0]!.id }),
      }),
    );
    expect(acceptInvitation.status).toBe(200);

    const memberOrganization = await auth.handler(
      new Request("https://amethyst.test/api/auth/organization/create", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: memberCookie ?? "",
          origin: "https://app.amethyst.test",
        },
        body: JSON.stringify({ name: "Unauthorized Tenant", slug: "unauthorized-tenant" }),
      }),
    );
    expect(memberOrganization.status).toBe(403);

    const signOut = await auth.handler(
      new Request("https://amethyst.test/api/auth/sign-out", {
        method: "POST",
        headers: { cookie: memberCookie ?? "", origin: "https://app.amethyst.test" },
      }),
    );
    expect(signOut.status).toBe(200);
  });
});
