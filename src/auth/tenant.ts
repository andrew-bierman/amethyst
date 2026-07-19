import { z } from "zod";
import { bytesToBase64Url } from "../shared/base64.ts";

/** Existing private-beta state migrates here before any second tenant exists. */
export const LEGACY_TENANT_ID = "legacy";

export const tenantIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "must be a portable tenant identifier");

export type TenantId = z.infer<typeof tenantIdSchema>;

/**
 * Produce an opaque internal principal key. Length-prefixing prevents
 * ambiguous tenant/subject concatenation; hashing avoids leaking either
 * external identifier into Durable Object names or registry keys.
 */
export async function tenantPrincipalId(tenantId: TenantId, subjectId: string): Promise<string> {
  const tenant = tenantIdSchema.parse(tenantId);
  if (!subjectId || subjectId.length > 512) throw new TypeError("Subject identifier is invalid.");
  const material = new TextEncoder().encode(`${tenant.length}:${tenant}${subjectId.length}:${subjectId}`);
  const digest = await crypto.subtle.digest("SHA-256", material);
  return `prn_${bytesToBase64Url(new Uint8Array(digest))}`;
}
