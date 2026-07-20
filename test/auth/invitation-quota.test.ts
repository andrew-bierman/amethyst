import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import initialAuthMigration from "../../migrations/0001_better_auth.sql?raw";
import invitationQuotaMigration from "../../migrations/0003_invitation_quota.sql?raw";
import { consumeInvitationQuota, enforceInvitationResendQuota } from "../../src/auth/invitation-quota.ts";
import { applySqlMigration } from "../support/sql-migration.ts";

describe("organization invitation quota", () => {
  beforeAll(async () => {
    await applySqlMigration(env.AUTH_DB!, initialAuthMigration);
    await applySqlMigration(env.AUTH_DB!, invitationQuotaMigration);
  });

  beforeEach(async () => {
    await env.AUTH_DB!.prepare('DELETE FROM "invitationQuota"').run();
    await env.AUTH_DB!.prepare('DELETE FROM "organization"').run();
    await env.AUTH_DB!.prepare('DELETE FROM "user"').run();
    await env
      .AUTH_DB!.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
      .bind("org-1", "Amethyst", "amethyst", Date.now())
      .run();
  });

  it("rejects the eleventh attempt by one actor in one tenant within a minute", async () => {
    const now = Date.UTC(2026, 6, 19, 12);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expect(
        consumeInvitationQuota({
          database: env.AUTH_DB!,
          organizationId: "org-1",
          actorId: "admin-1",
          now,
        }),
      ).resolves.toBe(true);
    }
    await expect(
      consumeInvitationQuota({
        database: env.AUTH_DB!,
        organizationId: "org-1",
        actorId: "admin-1",
        now,
      }),
    ).resolves.toBe(false);
  });

  it("shares the tenant daily quota across multiple administrators", async () => {
    const start = Date.UTC(2026, 6, 19);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await expect(
        consumeInvitationQuota({
          database: env.AUTH_DB!,
          organizationId: "org-1",
          actorId: attempt < 25 ? "admin-1" : "admin-2",
          now: start + attempt * 60_000,
        }),
      ).resolves.toBe(true);
    }
    await expect(
      consumeInvitationQuota({
        database: env.AUTH_DB!,
        organizationId: "org-1",
        actorId: "admin-3",
        now: start + 50 * 60_000,
      }),
    ).resolves.toBe(false);
  });

  it("atomically limits concurrent attempts", async () => {
    const now = Date.UTC(2026, 6, 19, 12);
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        consumeInvitationQuota({
          database: env.AUTH_DB!,
          organizationId: "org-1",
          actorId: "admin-1",
          now,
        }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(results.filter((allowed) => !allowed)).toHaveLength(10);
  });

  it("removes quota rows when a tenant is deleted", async () => {
    await consumeInvitationQuota({
      database: env.AUTH_DB!,
      organizationId: "org-1",
      actorId: "admin-1",
    });
    await env.AUTH_DB!.prepare('DELETE FROM "organization" WHERE "id" = ?').bind("org-1").run();
    expect(
      await env.AUTH_DB!.prepare('SELECT count(*) AS count FROM "invitationQuota"').first<{
        count: number;
      }>(),
    ).toEqual({ count: 0 });
  });

  it("limits pending-invitation resends using the session's active tenant", async () => {
    const now = Date.now();
    await env.AUTH_DB!.batch([
      env
        .AUTH_DB!.prepare(
          'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind("admin-1", "Admin", "admin@amethyst.test", 1, now, now),
      env
        .AUTH_DB!.prepare(
          'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
        )
        .bind("member-1", "org-1", "admin-1", "admin,member", now),
      env
        .AUTH_DB!.prepare(
          'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind("invite-1", "org-1", "member@amethyst.test", "member", "pending", now + 60_000, now, "admin-1"),
    ]);
    const getSession = async () => ({
      user: { id: "admin-1" },
      session: { activeOrganizationId: "org-1" },
    });
    const request = () =>
      new Request("https://api.amethyst.test/api/auth/organization/invite-member", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.amethyst.test" },
        body: JSON.stringify({ email: "member@amethyst.test", role: "member", resend: true }),
      });

    await consumeInvitationQuota({
      database: env.AUTH_DB!,
      organizationId: "org-1",
      actorId: "admin-1",
    });
    for (let resend = 0; resend < 9; resend += 1) {
      await expect(
        enforceInvitationResendQuota({
          request: request(),
          database: env.AUTH_DB!,
          trustedOrigin: "https://app.amethyst.test",
          getSession,
        }),
      ).resolves.toBeUndefined();
    }
    const rejected = await enforceInvitationResendQuota({
      request: request(),
      database: env.AUTH_DB!,
      trustedOrigin: "https://app.amethyst.test",
      getSession,
    });
    expect(rejected?.status).toBe(429);
  });
});
