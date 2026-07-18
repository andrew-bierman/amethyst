# Amethyst

Amethyst is a cloud-hosted, CRDT-backed collaborative markdown backend where AI agents, not humans, are the primary participants. A document is an ordered list of independently addressable sections; agents read, write, claim, and observe sections through MCP tools without ever touching CRDT internals, and concurrent edits converge without data loss or server-side tie-breaking. It's built on Cloudflare Workers + Durable Objects (one per section, plus one coordinator per document) with Yjs providing convergence, and Cloudflare's Agents SDK fronting the tool surface as an MCP server.

## Stack notes

- **Bun** is the package manager and local script/test runner only. It is *not* the deploy runtime: Cloudflare Workers run on workerd/V8 isolates, so Bun-specific APIs (`Bun.serve`, `bun:sqlite`, etc.) must never appear in Worker or Durable Object code.
- **Wrangler** is the deploy target and local dev server (`wrangler dev` runs on workerd, not Bun).
- **Vitest**, via `@cloudflare/vitest-pool-workers`, runs tests inside the actual Workers runtime so Durable Object behavior is exercised for real, not mocked.

## Install

```sh
bun install
```

## Develop

```sh
bun run dev
```

Boots a local Wrangler dev server. `GET /` returns a health-check JSON body (`{"status":"ok"}`).

## Test

```sh
bun run test
# or
bunx vitest
```

Note: use `bun run test` (not bare `bun test`) — Bun ships its own built-in test runner under the `bun test` name, which is a different tool from Vitest and does not know about the Durable-Object-aware `@cloudflare/vitest-pool-workers` pool this project relies on. The `test` script in `package.json` invokes Vitest.

## Typecheck

```sh
bunx tsc --noEmit
```

## Lint & format

```sh
bun run lint       # check (Biome)
bun run lint:fix   # apply safe fixes
bun run format     # format only
bun run check      # typecheck + lint + test, in that order
```
