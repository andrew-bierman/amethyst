const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

interface InvitationQuotaOptions {
  database: D1Database;
  organizationId: string;
  actorId: string;
  now?: number;
}

interface InvitationResendQuotaOptions {
  request: Request;
  database: D1Database;
  trustedOrigin: string;
  getSession: (headers: Headers) => Promise<{
    user: { id: string };
    session: { activeOrganizationId?: string | null };
  } | null>;
}

interface QuotaRule {
  name: string;
  scope: "actor" | "tenant";
  windowMs: number;
  max: number;
}

const QUOTA_RULES: readonly QuotaRule[] = [
  { name: "actor-minute", scope: "actor", windowMs: MINUTE_MS, max: 10 },
  { name: "actor-day", scope: "actor", windowMs: DAY_MS, max: 25 },
  { name: "tenant-minute", scope: "tenant", windowMs: MINUTE_MS, max: 20 },
  { name: "tenant-day", scope: "tenant", windowMs: DAY_MS, max: 50 },
];

function quotaKey(rule: QuotaRule, organizationId: string, actorId: string): string {
  const scope = rule.scope === "actor" ? actorId : "all";
  return `${rule.name}:${organizationId.length}:${organizationId}:${scope}`;
}

async function consumeQuota(
  database: D1Database,
  rule: QuotaRule,
  organizationId: string,
  actorId: string,
  now: number,
): Promise<boolean> {
  const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
  const row = await database
    .prepare(
      `INSERT INTO "invitationQuota" ("key", "organizationId", "actorId", "windowStart", "count", "updatedAt")
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT("key") DO UPDATE SET
         "windowStart" = excluded."windowStart",
         "count" = CASE
           WHEN "invitationQuota"."windowStart" = excluded."windowStart" THEN "invitationQuota"."count" + 1
           ELSE 1
         END,
         "updatedAt" = excluded."updatedAt"
       WHERE "invitationQuota"."windowStart" != excluded."windowStart" OR "invitationQuota"."count" < ?
       RETURNING "count"`,
    )
    .bind(
      quotaKey(rule, organizationId, actorId),
      organizationId,
      rule.scope === "actor" ? actorId : "*",
      windowStart,
      now,
      rule.max,
    )
    .first<{ count: number }>();
  return row !== null;
}

/**
 * Consumes durable invitation quotas after Better Auth has validated the
 * invitation, organization, inviter membership, and permission.
 */
export async function consumeInvitationQuota({
  database,
  organizationId,
  actorId,
  now = Date.now(),
}: InvitationQuotaOptions): Promise<boolean> {
  for (const rule of QUOTA_RULES) {
    if (!(await consumeQuota(database, rule, organizationId, actorId, now))) return false;
  }
  return true;
}

function rateLimitedResponse(): Response {
  return Response.json(
    {
      error: {
        code: "invitation_rate_limited",
        message: "Too many organization invitations. Try again later.",
        retryable: true,
      },
    },
    { status: 429, headers: { "retry-after": "60" } },
  );
}

/** Covers Better Auth's resend branch, which returns before invitation hooks. */
export async function enforceInvitationResendQuota({
  request,
  database,
  trustedOrigin,
  getSession,
}: InvitationResendQuotaOptions): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/api/auth/organization/invite-member") {
    return undefined;
  }
  if (request.headers.get("origin") !== trustedOrigin) return undefined;

  let body: { email?: unknown; organizationId?: unknown; resend?: unknown };
  try {
    body = (await request.clone().json()) as typeof body;
  } catch {
    return undefined;
  }
  if (body.resend !== true || typeof body.email !== "string") return undefined;

  const session = await getSession(request.headers);
  if (!session?.user.id) return undefined;
  const organizationId =
    typeof body.organizationId === "string"
      ? body.organizationId
      : typeof session.session.activeOrganizationId === "string"
        ? session.session.activeOrganizationId
        : undefined;
  if (!organizationId) return undefined;

  const membership = await database
    .prepare(
      `SELECT m."role" AS role
       FROM "invitation" AS i
       JOIN "member" AS m ON m."organizationId" = i."organizationId"
       WHERE i."organizationId" = ? AND lower(i."email") = lower(?) AND i."status" = 'pending'
         AND m."userId" = ?
       LIMIT 1`,
    )
    .bind(organizationId, body.email.trim(), session.user.id)
    .first<{ role: string }>();
  const roles = membership?.role.split(",").map((role) => role.trim());
  if (!roles?.some((role) => role === "owner" || role === "admin")) return undefined;

  return (await consumeInvitationQuota({
    database,
    organizationId,
    actorId: session.user.id,
  }))
    ? undefined
    : rateLimitedResponse();
}
