import type { CallerContext } from "../contracts/operations.ts";
import type { Env } from "../types.ts";
import { createAmethystAuth } from "./better-auth.ts";
import { tenantRoles } from "./permissions.ts";
import { tenantIdSchema, tenantPrincipalId } from "./tenant.ts";

export type HumanSessionOutcome =
  | { kind: "none" }
  | { kind: "tenant-required" }
  | { kind: "active"; caller: CallerContext };

/** Resolve a human session and re-check current organization membership. */
export async function resolveHumanSession(request: Request, env: Env): Promise<HumanSessionOutcome> {
  if (!env.AUTH_DB || !env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32 || !env.BETTER_AUTH_URL) {
    return { kind: "none" };
  }

  let baseURL: URL;
  try {
    baseURL = new URL(env.BETTER_AUTH_URL);
  } catch {
    return { kind: "none" };
  }
  if (baseURL.pathname !== "/" || baseURL.search || baseURL.hash) return { kind: "none" };

  const session = await createAmethystAuth({
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: baseURL.origin,
  }).api.getSession({ headers: request.headers });
  if (!session) return { kind: "none" };

  const tenantId = tenantIdSchema.safeParse(session.session.activeOrganizationId);
  if (!tenantId.success) return { kind: "tenant-required" };

  const membership = await env.AUTH_DB.prepare(
    'SELECT role FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(tenantId.data, session.user.id)
    .first<{ role: string }>();
  if (!membership || !(membership.role in tenantRoles)) return { kind: "tenant-required" };

  return {
    kind: "active",
    caller: {
      tenantId: tenantId.data,
      principalId: await tenantPrincipalId(tenantId.data, session.user.id),
      authentication: "human-session",
      sessionId: session.session.id,
      tenantRole: membership.role as keyof typeof tenantRoles,
    },
  };
}
