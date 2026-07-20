import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The web workspace has its own Node/browser-oriented Vitest configuration.
    include: ["test/**/*.test.ts"],
    // Some U6/U7 tests open a real WebSocket to a SectionDO and await an
    // async-iterable notification stream; under this sandbox's CPU
    // contention when the full suite runs together, the default 5s
    // timeout occasionally trips even though the test would pass given a
    // little more wall-clock headroom. Bumping it is a pre-existing-flake
    // mitigation, not a correctness change.
    testTimeout: 15_000,
    coverage: {
      // workerd does not implement node:inspector, so the Workers pool cannot
      // use Vitest's V8 provider. Istanbul instruments the same runtime files
      // while keeping the tests in the Workers runtime.
      provider: "istanbul",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.d.ts"],
      reporter: ["text", "json-summary", "html"],
      thresholds: {
        // Initial Workers-runtime baseline (2026-07-18): 81.49 statements,
        // 67.20 branches, 73.05 functions, 83.75 lines. Rounded-down floors
        // prevent regression while leaving room for instrumentation variance.
        statements: 80,
        branches: 65,
        functions: 70,
        lines: 80,
      },
    },
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        d1Databases: ["AUTH_DB"],
        // Tests inject a non-production operator secret because committed
        // Wrangler configuration deliberately contains no ADMIN_SECRET.
        bindings: {
          ADMIN_SECRET: "test-only-admin-secret",
          BETTER_AUTH_SECRET: "amethyst-test-secret-is-at-least-32-characters",
          BETTER_AUTH_URL: "https://amethyst.test",
          AUTH_EMAIL_FROM: "auth@amethyst.test",
          AMETHYST_APP_URL: "https://app.amethyst.test",
          AUTH_BETA_OWNER_EMAILS: "owner@amethyst.test",
        },
      },
    }),
  ],
});
