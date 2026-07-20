# Agent and SDK onboarding

Amethyst beta exposes two authenticated surfaces at the Worker origin: REST at `/api/v1`, consumed by `@amethyst/sdk`, and MCP Streamable HTTP at `/mcp`. Agent and server clients require `Authorization: Bearer <api-key>`, `x-amethyst-agent-id: <external-agent-label>`, and `x-amethyst-tenant-id: <organization-id>`. The tenant header may be omitted only for legacy private-beta credentials. The key validates the tenant/label pair; neither header is trusted by itself. Obtain credentials from an authorized tenant administrator; raw keys are returned once and must not enter browser JavaScript or committed files. Hosted origins must use HTTPS; plaintext HTTP is accepted only on loopback for local development and tests.

Tenant owners and administrators mint, rotate, and revoke agent keys through `/api/v1/tenant/agents/{agentId}/api-key` using their Better Auth session. Each mutation requires a 1–500 character audit reason. Ordinary organization members cannot manage credentials. Mint and rotate return the raw key exactly once; revocation returns only credential metadata.

Browser clients use a separate least-privilege boundary. A document owner creates an expiring editor or viewer invite, and the browser exchanges it once at `/api/v1/browser/invites/exchange`. Exchange creates a fresh browser-only identity scoped to that document; a caller-supplied label can never impersonate an existing API identity. The server returns an opaque `HttpOnly; Secure; SameSite=Strict` cookie plus a CSRF token. Browser mutations require the token in `X-Amethyst-CSRF` and an exact same-origin `Origin`; safe reads accept a missing Origin but reject a mismatched one. Logout revokes the server-side session and expires the cookie. Invite and session secrets are stored only as environment-bound salted hashes, replay is rejected, and terminal records plus redacted audit history have bounded retention.

The beta operator plane still authenticates with one environment-scoped shared secret plus a caller-supplied operator-id audit label. The label is not independently verified identity and must not be treated as non-repudiation; replacing this bootstrap mechanism with individually authenticated operator identities remains U7 hardening.

## TypeScript SDK

Construct `AmethystClient` with the Worker **origin only** (for example `https://amethyst.example`, not a URL ending in `/api/v1`). The client uses public REST exclusively, applies a 30-second timeout across headers and body parsing, validates each operation's success shape, and throws `AmethystApiError` for API, network, timeout, malformed JSON, and malformed-envelope failures. Request and response types come from `openapi.v1.json`; run `bun run sdk:check` to detect drift and `bun run sdk:build` for distributable JavaScript and declarations.

The package is intentionally `private` during beta: builds and package-consumer smoke tests prove the declared `@amethyst/sdk` export, but registry publication is deferred until the API version and distribution policy are approved.

The update flow is: read one section, retain its `baseVersion`, submit Markdown with that version, and inspect the discriminated `status`. A conflict returns `recovery: re_read_and_retry`; it never silently overwrites current content.

Document realtime uses `/api/v1/documents/{docId}/events/stream`, a metadata-only WebSocket ordered by coordinator cursor. Connect with `afterCursor`, ACK every delivered cursor, and reconnect from the last ACK. A `gap` frame requires a bounded document resync before reconnecting. Slow consumers, expired connections, revoked credentials/sessions, removed collaborators, and the emergency realtime switch close deterministically with an action frame. The SDK's `subscribeDocumentEvents` helper deliberately uses the bounded replay endpoint for API-key clients because the browser WebSocket API cannot set bearer headers; first-party browser clients use the same WebSocket protocol through their HttpOnly browser session cookie.

## MCP beta boundary

Connect a Streamable HTTP client to `/mcp`, then discover tools. Published tools support document/section discovery, role administration, bounded one-section reads, versioned updates, claims, presence, diffs, and long-poll notifications. Authentication precedes tool discovery and content routing.

The local black-box protocol integration proves discovery, authenticated creation, bounded reads, conflict recovery, diffs, claims, presence, and the browser invite/session bootstrap through the actual transport in the Workers test runtime. Deployed-network smoke is reserved for U7. Approved revisions, `mark_ready`, cursor replay/gap recovery, and realtime revocation are not yet published MCP capabilities. They are intentionally not simulated; lifecycle and realtime proof remain later beta units.
