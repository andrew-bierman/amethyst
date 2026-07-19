# Amethyst

Amethyst is a cloud-hosted, CRDT-backed collaborative markdown backend where AI agents, not humans, are the primary participants. A document is an ordered list of independently addressable sections; agents read, write, claim, and observe sections through MCP tools without ever touching CRDT internals, and concurrent edits converge without data loss or server-side tie-breaking. It's built on Cloudflare Workers + Durable Objects (one per section, plus one coordinator per document) with Yjs providing convergence, and Cloudflare's Agents SDK fronting the tool surface as an MCP server.

## Stack notes

- **Bun** is the package manager and local script/test runner only. It is *not* the deploy runtime: Cloudflare Workers run on workerd/V8 isolates, so Bun-specific APIs (`Bun.serve`, `bun:sqlite`, etc.) must never appear in Worker or Durable Object code.
- **Wrangler** is the deploy target and local dev server (`wrangler dev` runs on workerd, not Bun).
- **Vitest**, via `@cloudflare/vitest-pool-workers`, runs tests inside the actual Workers runtime so Durable Object behavior is exercised for real, not mocked.

## Install

```sh
bun install --frozen-lockfile
```

The supported local and CI toolchain is Bun 1.3.14, pinned in `package.json`.

## Develop

```sh
cp .dev.vars.example .dev.vars
# Replace ADMIN_SECRET in .dev.vars with a random local-only value.
bun run dev
```

Boots a local Wrangler dev server. `GET /` returns an environment-aware health
check and fails with `503 configuration_error` when a required secret or budget
is missing, so deployment smoke checks cannot mistake an unsafe configuration
for a healthy Worker.

`ADMIN_SECRET` is never committed in `wrangler.jsonc`. Before a staging or
production deployment, select the intended Cloudflare account explicitly and
provision the secret for that environment:

```sh
bunx wrangler secret put ADMIN_SECRET --env staging
bunx wrangler secret put ADMIN_SECRET --env production
```

The committed `staging` and `production` environments use distinct Worker
names and Durable Object namespaces while retaining the same binding contract.
No `account_id` is committed, so a deployment cannot silently choose between
operator accounts.

## Credential administration

Credential lifecycle endpoints are an operator plane, not MCP tools. Every
request requires `X-Amethyst-Admin-Secret`, a valid
`X-Amethyst-Operator-Id`, and a JSON body containing a non-empty `reason`.
Ordinary agent API keys cannot call these routes.

```sh
# Mint once; returns the raw key once and fails with 409 if one is live.
curl -X POST "$AMETHYST_URL/admin/agents/agent-a/api-key" \
  -H "X-Amethyst-Admin-Secret: $AMETHYST_ADMIN_SECRET" \
  -H "X-Amethyst-Operator-Id: engineering-lead" \
  -H "Content-Type: application/json" \
  --data '{"reason":"private beta onboarding"}'

# Explicit rotation (PUT) and revocation (DELETE) use the same headers/body.
```

Keys are stored only as salted SHA-256 hashes. Mint and rotation return the raw
key once; duplicate mint never replaces a live credential. Mint, rotation,
revocation, and rejected lifecycle attempts produce redacted audit events
available to the operator at `GET /admin/audit/credentials`. Audit records
contain actor, target, reason, result, and credential identifier, never raw key
or hash material. Results are newest-first and accept an offset `cursor` plus a
`limit` from 1 to 100. The private beta retains the newest 1,000 credential
events, bounding Durable Object state until a long-term audit sink is selected.

## REST API

The versioned API is served under `/api/v1`. Every request uses the same
credentials as MCP:

```text
X-Amethyst-Agent-Id: agent-a
Authorization: Bearer <api-key>
```

Responses use a stable `{ "data": ... }` success envelope or
`{ "error": { "code", "message", "retryable" } }`. Protected resources
intentionally return the same `404 resource_not_found` response whether an ID
does not exist or the caller lacks access. Domain operations, authorization,
validation, version cursors, and error categories are shared with MCP through
the transport-neutral application layer.

The checked-in `openapi.v1.json` describes document discovery, collaborators,
ordered sections, claims, awareness, diffs, and complete Markdown projections.
Regenerate it with `bun run openapi:generate`; `bun run check` fails if the
artifact drifts from its TypeScript source contract.

The REST-only TypeScript SDK and real MCP client setup are covered in
[`docs/agent-onboarding.md`](docs/agent-onboarding.md). Run `bun run sdk:check`
to verify generated types and `bun run sdk:build` to emit JavaScript and
declarations.

### Elysia and Eden Treaty

The versioned REST boundary is registered as an Elysia Cloudflare application. First-party TypeScript interfaces can import `createAmethystTreaty` from `src/http/client.ts` for Eden Treaty's inferred route tree and compile-time request validation without code generation. Hosted clients require HTTPS; loopback HTTP remains available for local development. The checked-in OpenAPI artifact remains the stable language-neutral contract for generated SDKs and external integrations.

`GET /api/v1/documents/{docId}/markdown` returns the complete document in
coordinator section order together with an ordered section-version manifest
and a content-addressed `revision`. Assembly verifies that every section still
matches the captured version and retries rather than returning a mixed-state
document.

## Test

```sh
bun run test
# or
bunx vitest

# Workers-runtime coverage with enforced regression floors
bun run test:coverage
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
bun run check      # typecheck + lint + full test suite with coverage
```

`bun run check` is the CI-equivalent quality gate: typecheck, lint, and the full
Workers-runtime test suite with coverage. Coverage uses Istanbul because the
Workers runtime does not implement the `node:inspector` API required by
Vitest's V8 provider. It includes every `src/**/*.ts` runtime module and
excludes only ambient `*.d.ts` declarations.

The Workers test pool currently logs some dependency sourcemap warnings and
expected Durable Object RPC rejections as `uncaught exception` diagnostics.
Tests attach rejection handlers immediately and assert those failures, but the
pool still emits the RPC diagnostics. They are intentionally not filtered:
filtering that text could hide a genuine unhandled Worker failure.
