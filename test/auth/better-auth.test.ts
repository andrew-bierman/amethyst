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
});
