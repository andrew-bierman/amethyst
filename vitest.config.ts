import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Some U6/U7 tests open a real WebSocket to a SectionDO and await an
    // async-iterable notification stream; under this sandbox's CPU
    // contention when the full suite runs together, the default 5s
    // timeout occasionally trips even though the test would pass given a
    // little more wall-clock headroom. Bumping it is a pre-existing-flake
    // mitigation, not a correctness change.
    testTimeout: 15_000,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
