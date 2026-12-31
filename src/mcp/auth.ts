/**
 * KTD9's minimal API-key-per-agent auth, applied at the MCP transport
 * boundary (U7) -- BEFORE any request reaches `AmethystMcpServer` (the
 * `McpAgent` Durable Object) or any content-bearing DO.
 *
 * Transport convention (a deliberate choice, since KTD9 leaves it
 * unspecified): a caller sends two headers on every request to `/mcp`:
 *
 *   X-Amethyst-Agent-Id: <agentId>
 *   Authorization: Bearer <raw-api-key>
 *   X-Amethyst-Tenant-Id: <organization-id> (omitted only for legacy keys)
 *
 * The agent supplies its external label and credential tenant; the bearer
 * token validates that pair and resolves it to an opaque internal principal (see
 * `RegistryDurableObject.mintApiKey`, exposed out-of-band via the `/admin`
 * route in `src/index.ts`, never through an MCP tool -- KTD9 states keys
 * are "generated out-of-band"). Splitting identity and credential into two
 * headers (rather than packing both into one bearer value) keeps parsing
 * trivial and keeps the bearer header itself looking like an ordinary
 * opaque token to any generic HTTP tooling/logging in between.
 *
 * `authenticateRequest` is a plain function, independent of any DO or the
 * `McpAgent` machinery, specifically so it can be unit-tested at the
 * "server/auth layer" (per the U7 test-scenario requirement) without
 * needing to drive a full MCP protocol session.
 */

import { z } from "zod";
import { isHumanSubject } from "../auth/human-subject.ts";
import { LEGACY_TENANT_ID, tenantIdSchema, tenantPrincipalId } from "../auth/tenant.ts";
import type { Env } from "../types.ts";
import { REGISTRY_NAME } from "./tools/shared.ts";

// Agent ids are minted out-of-band without a length cap, but the tenant
// principal derivation (`tenantPrincipalId`) rejects subjects over 512
// characters. Enforce the same bound here so an oversized label is a
// clean 401-style rejection instead of an uncaught throw after the
// registry lookup.
const agentIdSchema = z.string().trim().min(1).max(512);

export const AGENT_ID_HEADER = "x-amethyst-agent-id";
export const AGENT_TENANT_HEADER = "x-amethyst-tenant-id";

export type AuthOutcome =
  | { ok: true; callerAgentId: string; tenantId: string }
  | { ok: false; message: string };

function extractBearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization")?.trim();
  if (!header) return undefined;
  // Exactly one whitespace-free token: `Bearer` alone, a trailing space,
  // or a second word (`Bearer key extra`) are malformed, not just wrong.
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

/**
 * Resolves an incoming request to a `callerAgentId`, or a clear rejection
 * reason -- WITHOUT ever touching a coordinator or section DO, and without
 * calling the registry at all unless both required headers are present.
 */
export async function authenticateRequest(request: Request, env: Env): Promise<AuthOutcome> {
  const rawAgentId = request.headers.get(AGENT_ID_HEADER);
  const agentId = agentIdSchema.safeParse(rawAgentId ?? "");
  if (!agentId.success) {
    return {
      ok: false,
      message: rawAgentId ? `Invalid "${AGENT_ID_HEADER}" header.` : `Missing "${AGENT_ID_HEADER}" header.`,
    };
  }
  const presentedKey = extractBearerToken(request);
  if (!presentedKey) {
    return {
      ok: false,
      message: 'Missing or malformed "Authorization: Bearer <api-key>" header.',
    };
  }
  // An absent tenant header means the legacy tenant; a present-but-empty
  // or malformed one is an error, not a silent fallback to legacy.
  const rawTenant = request.headers.get(AGENT_TENANT_HEADER);
  const parsedTenant =
    rawTenant === null
      ? { success: true as const, data: LEGACY_TENANT_ID }
      : tenantIdSchema.safeParse(rawTenant.trim());
  if (!parsedTenant.success) {
    return { ok: false, message: `Invalid "${AGENT_TENANT_HEADER}" header.` };
  }

  const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
  const tenantId = parsedTenant.data;
  const valid = await registry.validateApiKey(agentId.data, presentedKey, tenantId);
  // A tenant key whose label is a person's user id would resolve to that
  // person's principal. Such a key is refused even if one was ever stored.
  if (!valid || (tenantId !== LEGACY_TENANT_ID && (await isHumanSubject(env, agentId.data)))) {
    return { ok: false, message: "Invalid API key for the given agent id." };
  }

  return {
    ok: true,
    callerAgentId:
      tenantId === LEGACY_TENANT_ID ? agentId.data : await tenantPrincipalId(tenantId, agentId.data),
    tenantId,
  };
}
