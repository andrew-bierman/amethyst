import type { Env } from "../types.ts";

/**
 * Human sessions and tenant agent credentials both resolve through
 * `tenantPrincipalId`, so an agent label equal to a Better Auth user id would
 * resolve to that person's principal. User ids are therefore reserved: they
 * can never be issued or accepted as an agent label.
 */
export async function isHumanSubject(env: Pick<Env, "AUTH_DB">, subjectId: string): Promise<boolean> {
  if (!env.AUTH_DB) return false;
  try {
    const row = await env.AUTH_DB.prepare('SELECT 1 AS "found" FROM "user" WHERE "id" = ? LIMIT 1')
      .bind(subjectId)
      .first();
    return row !== null;
  } catch (error) {
    // A database without the auth schema holds no people, and no human session
    // can resolve against it. Any other failure must not be read as "no match".
    if (error instanceof Error && error.message.includes("no such table: user")) return false;
    throw error;
  }
}
