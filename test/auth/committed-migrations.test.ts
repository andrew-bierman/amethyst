import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import initialAuthMigration from "../../migrations/0001_better_auth.sql?raw";
import rateLimitMigration from "../../migrations/0002_better_auth_rate_limit.sql?raw";
import invitationQuotaMigration from "../../migrations/0003_invitation_quota.sql?raw";
import { applySqlMigration } from "../support/sql-migration.ts";

describe("committed Better Auth migrations", () => {
  it("applies the initial schema and rate-limit upgrade to a blank D1 database", async () => {
    await applySqlMigration(env.AUTH_DB!, initialAuthMigration);
    await applySqlMigration(env.AUTH_DB!, rateLimitMigration);
    await applySqlMigration(env.AUTH_DB!, invitationQuotaMigration);

    const tables = await env
      .AUTH_DB!.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>();
    const names = tables.results.map(({ name }) => name);

    expect(names).toEqual(
      expect.arrayContaining([
        "account",
        "invitation",
        "invitationQuota",
        "member",
        "organization",
        "rateLimit",
        "session",
        "user",
        "verification",
      ]),
    );
    await expect(
      env
        .AUTH_DB!.prepare('INSERT INTO "rateLimit" ("id", "key", "count", "lastRequest") VALUES (?, ?, ?, ?)')
        .bind("rate-1", "signin:203.0.113.1", 1, Date.now())
        .run(),
    ).resolves.toMatchObject({ success: true });
  });
});
