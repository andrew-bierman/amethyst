import defaultEntry, { createServerEntry } from "@tanstack/react-start/server-entry";
import { browserClient } from "./server/amethyst.server";
import { hasExactRequestOrigin } from "./server/realtime-security";

function cookie(header: string | null, name: string): string | undefined {
  return header
    ?.split(";")
    .map((part) => part.trim().split("="))
    .find(([key]) => key === name)
    ?.slice(1)
    .join("=");
}

export default createServerEntry({
  async fetch(request) {
    const url = new URL(request.url);
    const realtime = /^\/api\/realtime\/([^/]+)$/.exec(url.pathname);
    if (!realtime) return defaultEntry.fetch(request);
    if (!hasExactRequestOrigin(request)) return new Response("Forbidden", { status: 403 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("Upgrade required", { status: 426 });
    const session = cookie(request.headers.get("cookie"), "__Host-amethyst_session");
    const csrf = cookie(request.headers.get("cookie"), "__Host-amethyst_csrf");
    if (!session || !csrf) return new Response("Unauthorized", { status: 401 });
    const afterCursor = Number(url.searchParams.get("afterCursor") ?? "0");
    if (!Number.isSafeInteger(afterCursor) || afterCursor < 0)
      return new Response("Invalid cursor", { status: 400 });
    return browserClient(`__Host-amethyst_session=${session}`, csrf).openDocumentEventStream(
      decodeURIComponent(realtime[1]!),
      afterCursor,
    );
  },
});
