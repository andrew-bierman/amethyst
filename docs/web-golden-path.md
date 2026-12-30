# Web golden path

The first-party web client is a focused collaboration surface, not a knowledge base. It runs as a separate TanStack Start Cloudflare Worker and talks to the Amethyst API through a Cloudflare service binding. Browser modules never import the SDK, backend implementation, or Durable Objects; TanStack server functions are the same-origin boundary and `@amethyst/sdk` is imported at runtime only by `apps/web/src/server/amethyst.server.ts` (document-scoped browser sessions) and `apps/web/src/server/workspace.server.ts` (signed-in human sessions).

## Start locally

Build the SDK before starting the web app:

```sh
bun run sdk:build
bun run dev
bun run web:dev
```

The API and web workers are intentionally separate. Configure the local `AMETHYST_API` service binding in `apps/web/wrangler.jsonc`; do not put an agent API key or browser session value in a `VITE_` variable. `bun run web:build`, `bun run web:test`, and `bun run web:typecheck` are the local quality gates. Deployment is owned by the staging runbook and is not part of this workflow.

## Start from a signed-in workspace

`/workspace` lets a signed-in person create and share documents without the API or SDK. It requires a Better Auth session and an active organization; without them it redirects to `/sign-in` or `/organizations`.

1. Create a document, optionally with initial section titles, one per line. Retrying the same title after a lost response reuses the operation ID, so it does not create a second document. If the document is created but a section is not, the page names the missing sections.
2. Add further sections from the document's entry. The editor itself cannot add sections.
3. Open the document in the editor. The web Worker creates a 60-second editor invite, exchanges it server-side, and sets the document-scoped cookies described below. The invite token never reaches the browser. Each open creates a new browser identity, so edits are attributed to that identity rather than to the signed-in person.
4. Invite a person as an editor or viewer. The one-time token is shown once and expires after the chosen time, up to 24 hours.
5. Connect an agent. Organization owners and administrators can issue a new key, which requires an audit reason and is shown once. A document owner can also give access to an agent that already has a key. If a new key is issued but the document grant fails, the Worker revokes that key.

Agent keys authenticate as an opaque principal derived from the organization and the agent ID, and document membership stores that principal rather than the visible label. The web Worker derives it when it grants access. A direct `addCollaborator` call for an organization's agent must pass the derived principal too, not the label. An agent ID cannot be a person's user ID or start with `browser:`; those identifiers are reserved, and a key is neither issued nor accepted for them.

## Join and collaborate

1. An owner creates a least-privilege browser invite from `/workspace`, the public API, or the SDK.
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
- Workspace requests forward only Better Auth cookies to the API. Workspace mutations also require the browser's `Origin` to match the web Worker, because the SDK replaces it with the API origin.
- Invitation tokens and agent keys shown in the workspace stay in component state and are not stored by the web app.
- Signing out first revokes the document session in that browser and clears its cookies, so a document opened from the workspace does not stay editable after sign-out.
- The web Worker emits CSP, frame, MIME, referrer, and permissions headers. Scripts, frames, objects, external connections, remote images, and unsafe form targets are denied by default.
- Preview code does not use `dangerouslySetInnerHTML`. React escapes stored content; only parsed HTTP(S) links become active and receive `noopener noreferrer`.
- Claims held by an unidentified participant are displayed but cannot be released by another browser participant.
- The production client bundle is checked for SDK, backend, Durable Object, Cloudflare binding, API-key, and browser-session implementation strings.

## Current beta boundary

Signed-in people can list, create, share, and open documents, add sections, and connect agents from `/workspace`. These operations still require the public API or SDK:

- removing collaborators, changing a person's role, and transferring ownership;
- rotating and revoking agent keys;
- deleting sections.

The ready/approved lifecycle is not in the public contract yet, so the web app does not show controls for it. Browser-scoped participants who join with an invitation can only read or edit their one document. They cannot create documents or administer roles.

`/organizations` and the home page do not link to `/workspace` yet; open it directly.
