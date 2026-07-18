/**
 * Merges this project's `Env` (src/types.ts) into the ambient `Cloudflare.Env`
 * that `import { env } from "cloudflare:workers"` and the
 * `@cloudflare/vitest-pool-workers` test harness (`import { env } from
 * "cloudflare:workers"` inside tests) are typed against. Without this, `env`
 * resolves to the empty `Cloudflare.Env` declared by `@cloudflare/workers-types`
 * and binding property access (e.g. `env.SECTION_DO`) doesn't type-check.
 */
import type { Env as AgentDocEnv } from "./types.ts";

declare global {
  namespace Cloudflare {
    interface Env extends AgentDocEnv {}
  }
}

export {};
