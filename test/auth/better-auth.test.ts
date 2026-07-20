import { env } from "cloudflare:test";
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import { createAmethystAuth } from "../../src/auth/better-auth.ts";

const TEST_SECRET = "amethyst-test-secret-is-at-least-32-characters";

describe("Amethyst Better Auth configuration", () => {
  it("rejects secrets that cannot safely sign sessions", () => {
    expect(() => createAmethystAuth({ database: env.AUTH_DB!, secret: "too-short" })).toThrow(
      "at least 32 characters",
    );
  });

  it("generates and applies the D1 schema for users, sessions, and organizations", async () => {
    const auth = createAmethystAuth({
      database: env.AUTH_DB!,
      secret: TEST_SECRET,
      baseURL: "https://amethyst.test",
    });
    const migrations = await getMigrations(auth.options);
    const sql = await migrations.compileMigrations();

    expect(sql).toContain('create table "user"');
    expect(sql).toContain('create table "session"');
    expect(sql).toContain('create table "organization"');
    expect(sql).toContain('create table "member"');
    expect(sql).toContain('create table "invitation"');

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
        "session",
        "user",
        "verification",
      ]),
    );
  });

  it("gates verified signup and tenant creation to private-beta owners", async () => {
    const verificationMessages: Array<{ email: string; url: string }> = [];
    const auth = createAmethystAuth({
      database: env.AUTH_DB!,
      secret: TEST_SECRET,
      baseURL: "https://amethyst.test",
      betaOwnerEmails: ["OWNER@amethyst.test"],
      sendVerificationEmail: async ({ user, url }) => {
        verificationMessages.push({ email: user.email, url });
      },
    });
    await (await getMigrations(auth.options)).runMigrations();

    const signUp = (email: string) =>
      auth.handler(
        new Request("https://amethyst.test/api/auth/sign-up/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://amethyst.test" },
          body: JSON.stringify({ name: "Beta User", email, password: "correct-horse-battery-staple" }),
        }),
      );

    const outsider = await signUp("outsider@amethyst.test");
    expect(outsider.status).toBe(400);

    const owner = await signUp("owner@amethyst.test");
    expect(owner.status).toBe(200);
    expect(await owner.json()).toMatchObject({ token: null, user: { emailVerified: false } });
    expect(verificationMessages).toEqual([
      { email: "owner@amethyst.test", url: expect.stringContaining("/api/auth/verify-email?token=") },
    ]);

    const beforeVerification = await auth.handler(
      new Request("https://amethyst.test/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://amethyst.test" },
        body: JSON.stringify({ email: "owner@amethyst.test", password: "correct-horse-battery-staple" }),
      }),
    );
    expect(beforeVerification.status).toBe(403);

    const verification = await auth.handler(new Request(verificationMessages[0]!.url));
    expect(verification.status).toBe(302);

    const signIn = await auth.handler(
      new Request("https://amethyst.test/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://amethyst.test" },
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
          origin: "https://amethyst.test",
        },
        body: JSON.stringify({ name: "Amethyst Beta", slug: "amethyst-beta" }),
      }),
    );
    expect(organization.status).toBe(200);
  });
});
