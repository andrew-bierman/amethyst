import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AmethystClient } from "../../../packages/sdk/src/client";
import { toApplicationError } from "../../../src/application/errors";
import {
  classifyRouteError,
  describeRouteError,
  type RouteErrorKind,
} from "../src/features/shell/route-error";
import { createHumanAuthGateway } from "../src/server/human-auth-gateway.server";

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject.");
}

describe("classifyRouteError", () => {
  it.each<[string, RouteErrorKind]>([
    ["AUTH_REQUIRED", "session-expired"],
    ["Valid browser session is required.", "session-expired"],
    ["The requested resource was not found.", "not-found"],
    ["The invitation or session was not found.", "not-found"],
    ["An active organization membership is required.", "tenant-required"],
    ["Document writes are temporarily disabled.", "unavailable"],
    ["Realtime connections are temporarily disabled.", "unavailable"],
    ["Credential issuance is temporarily disabled.", "unavailable"],
    ["Too many attempts. Please try again later.", "unavailable"],
    ["The server returned invalid JSON.", "unavailable"],
    ["Failed to fetch", "unavailable"],
    ["Failed to fetch dynamically imported module: https://app.amethyst.test/a.js", "unavailable"],
    ["NetworkError when attempting to fetch resource.", "unavailable"],
    ["Load failed", "unavailable"],
    ["The operation could not be completed.", "unknown"],
    ["Cannot read properties of undefined (reading 'title')", "unknown"],
    ["", "unknown"],
  ])("classifies %j as %s", (message, kind) => {
    expect(classifyRouteError(new Error(message))).toBe(kind);
  });

  it("does not match a known message embedded in other text", () => {
    expect(classifyRouteError(new Error("Document title: AUTH_REQUIRED"))).toBe("unknown");
  });

  it.each<[string, unknown, RouteErrorKind]>([
    ["a thrown string", "AUTH_REQUIRED", "session-expired"],
    ["an error-like object", { message: "The requested resource was not found." }, "not-found"],
    ["surrounding whitespace", new Error(" AUTH_REQUIRED\n"), "session-expired"],
    ["undefined", undefined, "unknown"],
    ["null", null, "unknown"],
    ["a number", 503, "unknown"],
    ["an empty object", {}, "unknown"],
    ["a non-string message", { message: { code: "AUTH_REQUIRED" } }, "unknown"],
    ["an array", ["AUTH_REQUIRED"], "unknown"],
  ])("handles %s", (_label, error, kind) => {
    expect(classifyRouteError(error)).toBe(kind);
  });

  it("ignores fields that do not survive serialization to the browser", () => {
    const error = Object.assign(new Error("Unexpected."), { status: 401, code: "unauthorized" });
    expect(classifyRouteError(error)).toBe("unknown");
  });
});

describe("messages produced by the real sources", () => {
  it.each(["DocumentNotFoundError", "NotCollaboratorError", "InsufficientCapabilityError"])(
    "recognizes the API message for %s",
    (name) => {
      const cause = Object.assign(new Error("internal detail"), { name });
      expect(classifyRouteError(toApplicationError(cause))).toBe("not-found");
    },
  );

  it.each<[string, () => Promise<Response>, RouteErrorKind]>([
    ["an unreachable API", () => Promise.reject(new TypeError("connection refused")), "unavailable"],
    ["an HTML failure page", async () => new Response("<h1>Down</h1>", { status: 502 }), "unavailable"],
    ["an unrecognized error body", async () => Response.json({ oops: true }, { status: 500 }), "unavailable"],
  ])("recognizes the SDK message for %s", async (_label, respond, kind) => {
    const client = new AmethystClient({
      origin: "https://api.amethyst.test",
      browserSession: { cookie: "session=test", csrfToken: "test" },
      fetch: respond,
    });
    expect(classifyRouteError(await rejection(client.getDocumentMetadata("doc-1")))).toBe(kind);
  });

  it.each<[number, RouteErrorKind]>([
    [401, "session-expired"],
    [404, "not-found"],
    [429, "unavailable"],
    [503, "unavailable"],
  ])("recognizes the auth gateway message for HTTP %i", async (status, kind) => {
    const gateway = createHumanAuthGateway({
      apiOrigin: "https://api.amethyst.test",
      fetch: async () => new Response(null, { status }),
    });
    const error = await rejection(
      gateway.request({ endpoint: "/get-session", method: "GET", requestContext: {} }),
    );
    expect(classifyRouteError(error)).toBe(kind);
  });
});

describe("messages copied from sources these tests cannot call", () => {
  // Read as text: the session guard needs a live request and the REST router needs the Workers runtime.
  it.each<[string, string, RouteErrorKind]>([
    ["../src/server/session.server.ts", "AUTH_REQUIRED", "session-expired"],
    ["../../../src/http/router.ts", "Valid browser session is required.", "session-expired"],
    ["../../../src/http/router.ts", "An active organization membership is required.", "tenant-required"],
  ])("%s still sends %j", (path, message, kind) => {
    const source = readFileSync(join(import.meta.dirname, path), "utf8");
    expect(source).toContain(JSON.stringify(message));
    expect(classifyRouteError(new Error(message))).toBe(kind);
  });
});

describe("describeRouteError", () => {
  it.each([
    ["AUTH_REQUIRED", "session-expired", "home"],
    ["The requested resource was not found.", "not-found", "home"],
    ["An active organization membership is required.", "tenant-required", "organizations"],
    ["Failed to fetch", "unavailable", "retry"],
    ["boom", "unknown", "retry"],
  ])("offers a next step for %j", (message, kind, primaryAction) => {
    const view = describeRouteError(new Error(message));
    expect(view).toMatchObject({ kind, primaryAction });
    expect(view.title).not.toBe("");
    expect(view.body).not.toBe("");
  });

  it("never exposes the raw message or stack", () => {
    const error = new Error("secret-token-123 at /srv/worker.ts");
    error.stack = "Error: secret-token-123\n    at load (/srv/worker.ts:1:1)";
    const rendered = JSON.stringify(describeRouteError(error));
    expect(rendered).not.toContain("secret-token-123");
    expect(rendered).not.toContain("worker.ts");
  });
});
