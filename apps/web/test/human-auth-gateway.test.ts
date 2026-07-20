import { describe, expect, it, vi } from "vitest";
import {
  createHumanAuthGateway,
  type HumanAuthError,
  splitSetCookieHeader,
} from "../src/server/human-auth-gateway.server";

describe("human auth gateway", () => {
  it("relays Better Auth cookies and trusted browser request metadata", async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.url).toBe("https://api.amethyst.internal/api/auth/sign-in/email");
      expect(request.headers.get("origin")).toBe("https://app.amethyst.test");
      expect(request.headers.get("cookie")).toBe("better-auth.session_token=old");
      expect(request.headers.get("cf-connecting-ip")).toBe("203.0.113.10");
      expect(await request.json()).toEqual({ email: "lead@example.com", password: "secret" });
      return new Response(JSON.stringify({ user: { id: "user-1" } }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie":
            "better-auth.session_token=new; Path=/; HttpOnly; Secure; SameSite=Lax, better-auth.session_data=data; Path=/; HttpOnly; Secure; SameSite=Lax",
        },
      });
    });
    const gateway = createHumanAuthGateway({ fetch, apiOrigin: "https://api.amethyst.internal" });

    const response = await gateway.request({
      endpoint: "/sign-in/email",
      method: "POST",
      body: { email: "lead@example.com", password: "secret" },
      requestContext: {
        origin: "https://app.amethyst.test",
        cookie: "document-capability=secret; better-auth.session_token=old; analytics-id=tracking",
        clientIp: "203.0.113.10",
      },
    });

    expect(response.data).toEqual({ user: { id: "user-1" } });
    expect(response.setCookies).toHaveLength(2);
    expect(response.setCookies.every((cookie) => cookie.includes("HttpOnly"))).toBe(true);
  });

  it("rejects endpoint traversal before calling the API service", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const gateway = createHumanAuthGateway({ fetch, apiOrigin: "https://api.amethyst.internal" });

    await expect(
      gateway.request({ endpoint: "/../admin", method: "GET", requestContext: {} }),
    ).rejects.toMatchObject({ code: "INVALID_AUTH_ENDPOINT" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns stable safe errors instead of upstream details", async () => {
    const gateway = createHumanAuthGateway({
      apiOrigin: "https://api.amethyst.internal",
      fetch: async () =>
        new Response(JSON.stringify({ message: "SQLITE_CONSTRAINT user secret@example.com" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });

    await expect(
      gateway.request({ endpoint: "/sign-in/email", method: "POST", requestContext: {} }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<HumanAuthError>>({
        code: "AUTH_INVALID_CREDENTIALS",
        status: 401,
        message: "The email or password is incorrect.",
      }),
    );
  });

  it("does not expose service-binding failures", async () => {
    const gateway = createHumanAuthGateway({
      apiOrigin: "https://api.amethyst.internal",
      fetch: async () => {
        throw new Error("connect ECONNREFUSED secret-internal-host");
      },
    });

    await expect(
      gateway.request({ endpoint: "/get-session", method: "GET", requestContext: {} }),
    ).rejects.toMatchObject({
      code: "AUTH_UNAVAILABLE",
      status: 503,
      message: "Authentication is temporarily unavailable.",
    });
  });

  it("splits combined expiry cookies without splitting Expires dates", () => {
    expect(
      splitSetCookieHeader(
        "better-auth.session_token=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly, better-auth.session_data=; Max-Age=0; Path=/; HttpOnly",
      ),
    ).toEqual([
      "better-auth.session_token=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly",
      "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly",
    ]);
  });

  it("does not relay unrelated upstream cookies", async () => {
    const gateway = createHumanAuthGateway({
      apiOrigin: "https://api.amethyst.internal",
      fetch: async () =>
        new Response(JSON.stringify({ ok: true }), {
          headers: {
            "content-type": "application/json",
            "set-cookie":
              "document-capability=secret; Path=/; HttpOnly, __Secure-better-auth.session_token=session; Path=/; HttpOnly",
          },
        }),
    });

    const result = await gateway.request({
      endpoint: "/get-session",
      method: "GET",
      requestContext: {},
    });

    expect(result.setCookies).toEqual([
      "__Secure-better-auth.session_token=session; Path=/; HttpOnly",
    ]);
  });

  it("sanitizes malformed successful JSON responses", async () => {
    const gateway = createHumanAuthGateway({
      apiOrigin: "https://api.amethyst.internal",
      fetch: async () =>
        new Response("not-json", { headers: { "content-type": "application/json" } }),
    });

    await expect(
      gateway.request({ endpoint: "/get-session", method: "GET", requestContext: {} }),
    ).rejects.toMatchObject({ code: "AUTH_UNAVAILABLE", status: 503 });
  });
});
