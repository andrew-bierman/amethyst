import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import initialAuthMigration from "../../migrations/0001_better_auth.sql?raw";
import rateLimitMigration from "../../migrations/0002_better_auth_rate_limit.sql?raw";

describe("committed Better Auth migrations", () => {
  it("applies the initial schema and rate-limit upgrade to a blank D1 database", async () => {
    const applyMigration = async (sql: string) => {
      const statements = sql
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean);
      await env.AUTH_DB!.batch(statements.map((statement) => env.AUTH_DB!.prepare(statement)));
    };
    await applyMigration(initialAuthMigration);
    await applyMigration(rateLimitMigration);

    const tables = await env.AUTH_DB!.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all<{ name: string }>();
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
    await expect(
      env.AUTH_DB!.prepare(
        'INSERT INTO "rateLimit" ("id", "key", "count", "lastRequest") VALUES (?, ?, ?, ?)',
      )
        .bind("rate-1", "signin:203.0.113.1", 1, Date.now())
        .run(),
    ).resolves.toMatchObject({ success: true });
  });
});
