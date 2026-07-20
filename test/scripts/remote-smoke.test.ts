import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runRemoteSmoke } from "../../scripts/remote-smoke.mjs";
import worker from "../../src/index.ts";

const workerFetch: typeof fetch = async (input, init) => {
  if (new URL(input instanceof Request ? input.url : input.toString()).hostname === "app.example") {
    return new Response("<main>Amethyst private beta</main>", {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; object-src 'none'; frame-ancestors 'none'",
      },
    });
  }
  const context = createExecutionContext();
  const response = await worker.fetch(new Request(input, init), env, context);
  await waitOnExecutionContext(context);
  return response;
};

describe("remote staging smoke", () => {
  it("proves the release path through the real Worker boundary", async () => {
    const result = await runRemoteSmoke({
      origin: "https://worker.example",
      webOrigin: "https://app.example",
      adminSecret: env.ADMIN_SECRET,
      fetchImpl: workerFetch,
      expectedEnvironment: "local",
    });

    expect(result.status).toBe("passed");
    expect(result.checks.map((check) => check.name)).toEqual([
      "health",
      "web_worker",
      "credential_mint",
      "mcp_discovery",
      "document_lifecycle",
      "browser_participation",
      "beta_activation",
      "beta_exercise_cleanup",
      "credential_revocation",
    ]);
  });

  it("revokes a credential when the mint response is lost after commit", async () => {
    let cleanupAttempted = false;
    const lossyFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.includes("/admin/agents/") && init?.method === "DELETE") cleanupAttempted = true;
      const response = await workerFetch(input, init);
      if (url.pathname.includes("/admin/agents/") && init?.method === "POST") {
        throw new Error("response lost after commit");
      }
      return response;
    };

    await expect(
      runRemoteSmoke({
        origin: "https://worker.example",
        webOrigin: "https://app.example",
        adminSecret: env.ADMIN_SECRET,
        fetchImpl: lossyFetch,
        expectedEnvironment: "local",
      }),
    ).rejects.toThrow("response lost after commit");
    expect(cleanupAttempted).toBe(true);
  });

  it("still revokes the credential when beta cleanup loses its response", async () => {
    let betaCleanupAttempted = false;
    let credentialCleanupAttempted = false;
    const lossyCleanupFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const response = await workerFetch(input, init);
      if (url.pathname.startsWith("/admin/beta/exercises/") && init?.method === "DELETE") {
        betaCleanupAttempted = true;
        throw new Error("beta cleanup response lost after commit");
      }
      if (url.pathname.includes("/admin/agents/") && init?.method === "DELETE") {
        credentialCleanupAttempted = true;
      }
      return response;
    };

    await expect(
      runRemoteSmoke({
        origin: "https://worker.example",
        webOrigin: "https://app.example",
        adminSecret: env.ADMIN_SECRET,
        fetchImpl: lossyCleanupFetch,
        expectedEnvironment: "local",
      }),
    ).rejects.toThrow("Remote staging smoke or cleanup failed");
    expect(betaCleanupAttempted).toBe(true);
    expect(credentialCleanupAttempted).toBe(true);
  });

  it("logs out an editor session when browser participation fails midway", async () => {
    let cookie = "";
    let failBrowserRead = true;
    const interruptedBrowserFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const response = await workerFetch(input, init);
      if (url.pathname === "/api/v1/browser/invites/exchange") {
        cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
      }
      if (
        failBrowserRead &&
        cookie &&
        url.pathname.includes("/sections/") &&
        new Headers(init?.headers).get("cookie") === cookie
      ) {
        failBrowserRead = false;
        return Response.json(
          { error: { code: "injected", message: "failure", retryable: true } },
          { status: 500 },
        );
      }
      return response;
    };

    await expect(
      runRemoteSmoke({
        origin: "https://worker.example",
        webOrigin: "https://app.example",
        adminSecret: env.ADMIN_SECRET,
        fetchImpl: interruptedBrowserFetch,
        expectedEnvironment: "local",
      }),
    ).rejects.toThrow();
    expect(cookie).not.toBe("");
    const rejected = await workerFetch("https://worker.example/api/v1/documents", {
      headers: { cookie },
    });
    expect(rejected.status).toBe(401);
  });

  it("fails within the configured bound when the staging edge stalls", async () => {
    const stalledFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });

    await expect(
      runRemoteSmoke({
        origin: "https://worker.example",
        webOrigin: "https://app.example",
        adminSecret: "secret",
        fetchImpl: stalledFetch,
        expectedEnvironment: "local",
        requestTimeoutMs: 5,
      }),
    ).rejects.toThrow();
  });

  it("rejects a release whose API responses cannot be correlated", async () => {
    const uncorrelatedFetch: typeof fetch = async (input, init) => {
      const response = await workerFetch(input, init);
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname === "worker.example" && url.pathname === "/") {
        response.headers.delete("x-amethyst-request-id");
      }
      return response;
    };

    await expect(
      runRemoteSmoke({
        origin: "https://worker.example",
        webOrigin: "https://app.example",
        adminSecret: env.ADMIN_SECRET,
        fetchImpl: uncorrelatedFetch,
        expectedEnvironment: "local",
      }),
    ).rejects.toThrow("health omitted the server-generated request ID");
  });
});
