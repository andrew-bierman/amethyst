import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SECURITY_HEADERS } from "../src/start";

function files(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe("web trust boundary", () => {
  it("commits a restrictive hostile-content policy", () => {
    const policy = SECURITY_HEADERS["content-security-policy"];
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
  });

  it("keeps SDK, backend, and Durable Object imports out of production client modules", () => {
    const clientFiles = files(join(import.meta.dirname, "../src")).filter(
      (path) =>
        !path.includes(".server.") &&
        !path.includes("/functions/") &&
        !path.endsWith("start.ts") &&
        !path.includes("api.realtime"),
    );
    const source = clientFiles.map((path) => readFileSync(path, "utf8")).join("\n");
    expect(source).not.toMatch(/from ["']@amethyst\/sdk/);
    expect(source).not.toMatch(/durable-objects|\/src\/server|cloudflare:workers/);
  });

  it("renders preview and canonical Markdown through inert form elements", () => {
    const route = readFileSync(join(import.meta.dirname, "../src/routes/documents.$docId.tsx"), "utf8");
    expect(route).not.toContain("dangerouslySetInnerHTML");
    expect(route).toContain("<SafeMarkdownPreview markdown={draft}");
    expect(route).toContain('<textarea id="raw-markdown" readOnly');
  });
});
