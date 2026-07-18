import { authenticateRequest } from "./mcp/auth.ts";
import { AmethystMcpServer } from "./mcp/server.ts";
import { REGISTRY_NAME } from "./mcp/tools/shared.ts";
import { timingSafeEqual } from "./shared/timing-safe-equal.ts";
import type { Env } from "./types.ts";

export { DocumentCoordinatorDurableObject } from "./durable-objects/document-coordinator-do.ts";
export { RegistryDurableObject } from "./durable-objects/registry-do.ts";
export { SectionDurableObject } from "./durable-objects/section-do.ts";
export { AmethystMcpServer } from "./mcp/server.ts";

const mcpHandler = AmethystMcpServer.serve("/mcp");

function unauthorized(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, { status: 401 });
}

/**
 * Out-of-band API-key minting (KTD9: "keys are generated out-of-band").
 * Deliberately NOT an MCP tool -- an agent needs a key before it can call
 * any MCP tool at all, so minting can't itself be gated by the same auth
 * this route exists to bootstrap. Instead it's a separate admin-only HTTP
 * route, gated by a shared secret (`env.ADMIN_SECRET`, see wrangler.jsonc /
 * types.ts). An operator calls this directly (e.g. via `curl` against a
 * `wrangler dev`/deployed Worker) to mint a new agent's key and hands the
 * raw key to that agent out-of-band -- the key is returned exactly once
 * here and is never stored or logged in plaintext afterward.
 */
async function handleMintApiKey(request: Request, env: Env, agentId: string): Promise<Response> {
  const providedSecret = request.headers.get("x-amethyst-admin-secret");
  if (!env.ADMIN_SECRET || !providedSecret || !timingSafeEqual(providedSecret, env.ADMIN_SECRET)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const registry = env.REGISTRY_DO.getByName(REGISTRY_NAME);
  const apiKey = await registry.mintApiKey(agentId);
  return Response.json({ agentId, apiKey });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return Response.json({ status: "ok" });
    }

    const mintMatch = /^\/admin\/agents\/([^/]+)\/api-key$/.exec(url.pathname);
    if (mintMatch && request.method === "POST") {
      return handleMintApiKey(request, env, decodeURIComponent(mintMatch[1]!));
    }

    if (url.pathname === "/mcp") {
      const auth = await authenticateRequest(request, env);
      if (!auth.ok) return unauthorized(auth.message);

      // Threads the resolved identity onto this MCP session's Durable
      // Object via `ctx.props` -- the exact mechanism `McpAgent.serve()`
      // itself reads internally (`getAgentByName(namespace, name, { props:
      // ctx.props, ... })`) and the same one `OAuthProvider` relies on for
      // its own auth model. Every tool handler in `AmethystMcpServer` reads
      // `this.props.callerAgentId` -- never a raw key. `ExecutionContext`
      // doesn't declare `.props` in its ambient type, hence the cast.
      (ctx as ExecutionContext & { props?: Record<string, unknown> }).props = {
        callerAgentId: auth.callerAgentId,
      };

      return mcpHandler.fetch(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
