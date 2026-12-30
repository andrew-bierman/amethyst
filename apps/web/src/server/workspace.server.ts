import { env as workerEnv } from "cloudflare:workers";
import { AmethystClient } from "@amethyst/sdk";
import { getRequest, getRequestHeader } from "@tanstack/react-start/server";
import { humanAuthRequest } from "./human-auth.server";
import { filterAuthCookieHeader } from "./human-auth-gateway.server";
import { hasExactRequestOrigin } from "./realtime-security";
import { WorkspaceError } from "./workspace-operations.server";

const env = workerEnv as unknown as { AMETHYST_API: Fetcher; AMETHYST_API_ORIGIN?: string };
const API_ORIGIN = env.AMETHYST_API_ORIGIN ?? "https://api.amethyst.internal";
const apiFetch: typeof fetch = (input, init) => env.AMETHYST_API.fetch(new Request(input, init));

/** Forwards only Better Auth cookies, so a document-scoped browser session cannot take precedence. */
export function humanClient(): AmethystClient {
  const cookie = filterAuthCookieHeader(getRequestHeader("cookie"));
  if (!cookie) throw new WorkspaceError("unauthorized", "Sign in to use the workspace.");
  return new AmethystClient({ origin: API_ORIGIN, humanSession: { cookie }, fetch: apiFetch });
}

/**
 * The SDK sends the API's own origin on mutations, which hides the browser's
 * origin from the API. Check it here instead, before any state changes.
 */
export function requireWebOrigin(): void {
  if (!hasExactRequestOrigin(getRequest())) {
    throw new WorkspaceError("invalid_request", "This request did not come from the Amethyst web app.");
  }
}

export function humanMutationClient(): AmethystClient {
  requireWebOrigin();
  return humanClient();
}

export async function activeTenantId(): Promise<string> {
  const { data } = await humanAuthRequest({ endpoint: "/get-session", method: "GET" });
  // Better Auth answers a missing or expired session with null, not an error.
  if (data === null) {
    throw new WorkspaceError("unauthorized", "Your session has expired. Sign in again to continue.");
  }
  const session = typeof data === "object" && data !== null && "session" in data ? data.session : undefined;
  const tenantId =
    typeof session === "object" && session !== null && "activeOrganizationId" in session
      ? session.activeOrganizationId
      : undefined;
  if (typeof tenantId !== "string" || !tenantId) {
    throw new WorkspaceError("tenant_required", "Choose an active organization before using the workspace.");
  }
  return tenantId;
}
