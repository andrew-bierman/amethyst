# Web golden path

The first-party web client is a focused collaboration surface, not a knowledge base. It runs as a separate TanStack Start Cloudflare Worker and talks to the Amethyst API through a Cloudflare service binding. Browser modules never import the SDK, backend implementation, or Durable Objects; TanStack server functions are the same-origin boundary and `@amethyst/sdk` is imported only by `apps/web/src/server/amethyst.server.ts`.

## Start locally

Build the SDK before starting the web app:

```sh
bun run sdk:build
bun run dev
bun run web:dev
```

The API and web workers are intentionally separate. Configure the local `AMETHYST_API` service binding in `apps/web/wrangler.jsonc`; do not put an agent API key or browser session value in a `VITE_` variable. `bun run web:build`, `bun run web:test`, and `bun run web:typecheck` are the local quality gates. Deployment is owned by the staging runbook and is not part of this workflow.

## Join and collaborate

1. An owner creates a least-privilege browser invite through the public API or SDK.
2. The participant pastes the one-time invite token on the web landing page.
3. The web Worker exchanges it server-side and sets the API session and CSRF value as `HttpOnly`, `Secure`, `SameSite=Strict` cookies. JavaScript receives only the scoped document ID, role, and expiry.
4. The participant selects a section and edits it through Milkdown. Saves use the section's exact `baseVersion`.
5. Metadata-only WebSocket frames notify the page about content, structure, presence, and claim changes. The client acknowledges cursors and re-reads public projections; Markdown is never carried in realtime frames.
6. Preview renders a deliberately limited safe projection. Stored HTML, scripts, image syntax, and unsafe URL schemes remain inert. The Markdown tab shows the current canonical whole-document projection in a read-only textarea.
7. Logout revokes the backend session and expires both browser cookies.

## Conflict and reconnect recovery

An overlapping or stale save never overwrites the live section. The editor becomes an inert read-only draft so the participant can copy their work, and the recovery control explicitly reloads the current section and whole-document projection. Switching sections cancels pending debounced saves, and each submitted save captures its original section ID and base version.

Realtime resumes from the last acknowledged cursor. A bounded-history gap triggers a full metadata, section, claim, presence, and Markdown projection resync before reconnect. Periodic heartbeat and metadata refresh remain a resilience fallback, not the collaboration transport.

## Security boundary

- Private server-function responses use `Cache-Control: no-store`.
- Mutations forward the server-held CSRF value and an exact API origin through the SDK.
- The web Worker emits CSP, frame, MIME, referrer, and permissions headers. Scripts, frames, objects, external connections, remote images, and unsafe form targets are denied by default.
- Preview code does not use `dangerouslySetInnerHTML`. React escapes stored content; only parsed HTTP(S) links become active and receive `noopener noreferrer`.
- Claims held by an unidentified participant are displayed but cannot be released by another browser participant.
- The production client bundle is checked for SDK, backend, Durable Object, Cloudflare binding, API-key, and browser-session implementation strings.

## Current beta boundary

The public contract does not yet expose document creation, role administration, or ready/approved lifecycle operations to a browser-scoped participant. Those controls are intentionally absent rather than simulated in client code. Owners perform those operations through the public agent/API surface until the contract adds browser-safe, server-enforced operations.
