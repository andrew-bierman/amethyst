import type { Env } from "./types.ts";

export { DocumentCoordinatorDurableObject } from "./durable-objects/document-coordinator-do.ts";
export { SectionDurableObject } from "./durable-objects/section-do.ts";

/**
 * Placeholder Worker entry point for U1 (repo scaffolding).
 *
 * Responds to a health-check fetch so `wrangler dev` has something to boot
 * against. The MCP tool surface (U7) replaces this handler.
 */
export default {
  async fetch(request: Request, _env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return Response.json({ status: "ok" });
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
