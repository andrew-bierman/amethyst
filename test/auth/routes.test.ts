import { createExecutionContext, env } from "cloudflare:test";
import { getMigrations } from "better-auth/db/migration";
import { beforeAll, describe, expect, it } from "vitest";
import { createAmethystAuth } from "../../src/auth/better-auth.ts";
import worker from "../../src/index.ts";
import type { Env } from "../../src/types.ts";

beforeAll(async () => {
  const auth = createAmethystAuth({
    database: env.AUTH_DB!,
    secret: env.BETTER_AUTH_SECRET!,
    baseURL: env.BETTER_AUTH_URL!,
  });
  await (await getMigrations(auth.options)).runMigrations();
});

describe("Better Auth Worker routes", () => {
  it("serves the session endpoint from the configured D1 authority", async () => {
    const response = await worker.fetch(
      new Request("https://amethyst.test/api/auth/get-session"),
      env,
      createExecutionContext(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
  });

  it("fails closed without leaking which auth setting is absent", async () => {
    const response = await worker.fetch(
      new Request("https://amethyst.test/api/auth/get-session"),
      { ...env, AUTH_DB: undefined } as Env,
      createExecutionContext(),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: "auth_unavailable",
        message: "Human authentication is not configured.",
        retryable: false,
      },
    });
  });

  it.each(["EMAIL", "AUTH_EMAIL_FROM", "AMETHYST_APP_URL", "AUTH_BETA_OWNER_EMAILS"] as const)(
    "fails closed when %s is absent from otherwise complete auth configuration",
    async (field) => {
      const response = await worker.fetch(
        new Request("https://amethyst.test/api/auth/get-session"),
        { ...env, [field]: undefined } as Env,
        createExecutionContext(),
      );

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: {
          code: "auth_unavailable",
          message: "Human authentication is not configured.",
          retryable: false,
        },
      });
    },
  );

  it("rejects a callback base URL containing a path", async () => {
    const response = await worker.fetch(
      new Request("https://amethyst.test/api/auth/get-session"),
      { ...env, BETTER_AUTH_URL: "https://amethyst.test/untrusted-path" } as Env,
      createExecutionContext(),
    );

    expect(response.status).toBe(503);
  });
});
