# Staging runbook

This runbook deliberately does not name or infer a Cloudflare account. Amethyst has more than one locally available account, so the operator must select the intended account explicitly and record the account ID in the protected deployment environment, never in the repository.

## One-time account setup

1. Create a protected GitHub `staging` environment and require approval for deployments.
2. Create the D1 database in that account and retain the returned UUID:

   ```sh
   CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler d1 create amethyst-auth-staging
   ```

3. Configure these protected GitHub environment variables: `CLOUDFLARE_ACCOUNT_ID`, `AMETHYST_D1_DATABASE_ID`, `AMETHYST_D1_DATABASE_NAME` (`amethyst-auth-staging`), `BETTER_AUTH_URL`, `AUTH_EMAIL_FROM`, `AMETHYST_APP_URL`, `AUTH_BETA_OWNER_EMAILS`, and the exact string booleans `WRITE_ENABLED`, `MINTING_ENABLED`, and `REALTIME_ENABLED` (initially `true`).
4. Configure these protected GitHub environment secrets: a least-privilege `CLOUDFLARE_API_TOKEN`, independent high-entropy `ADMIN_SECRET` and `BETTER_AUTH_SECRET` values, with the latter at least 32 characters.
5. Confirm `bunx wrangler whoami` reports the selected account before any first deployment. Stop if the account name or ID differs from the deployment record.

`wrangler.jsonc` declares both Worker secrets as required. The deployment workflow renders the account-specific D1 binding into an ignored, runner-ephemeral configuration, applies committed migrations before code deployment, and provisions secrets without writing their values to the repository. Raw operator, API, invite, browser-session, and CSRF secrets must never enter CI output or a deployment record.

## Release procedure

Run the `Deploy staging` workflow manually against the candidate revision. The protected `staging` environment supplies the explicit account, D1 UUID, public auth configuration, and secrets. The workflow runs the full quality gate, renders configuration, applies D1 migrations, provisions secrets, deploys the API first, builds and deploys the web Worker, then runs the remote release smoke. The smoke uses a unique operator-minted credential and revokes it during cleanup; output contains check names and timings, never keys or document content.

For an operator-run release from a clean checkout, export the same protected values and render the ignored configuration beside `wrangler.jsonc` so relative source and migration paths remain valid:

```sh
bun install --frozen-lockfile
bun run check
bun run staging:config .wrangler.staging.generated.json
bunx wrangler d1 migrations apply AUTH_DB --env staging --remote --config .wrangler.staging.generated.json
bunx wrangler secret bulk --env staging --config .wrangler.staging.generated.json
bunx wrangler deploy --env staging --strict --config .wrangler.staging.generated.json
bunx wrangler deployments list --env staging --config .wrangler.staging.generated.json
bun run --cwd apps/web build:staging
bunx wrangler deploy --cwd apps/web --env staging --strict
bunx wrangler deployments list --cwd apps/web --env staging
AMETHYST_SMOKE_URL=<staging-api-origin> AMETHYST_WEB_URL=<staging-web-origin> bun run staging:smoke
```

Deploy the API first because the web Worker has a service binding to `amethyst-staging`. Record the git revision, both Worker version IDs and deployment IDs, selected account, operator, and UTC time. The automated smoke proves API and web health, MCP mutation with REST cross-surface visibility, complete Markdown, browser invite/session/logout, and agent-key revocation without logging document content. A release is not accepted until its deployment record also attaches the targeted realtime replay/revocation, quota, kill-switch, observability-query, and rollback-rehearsal evidence required by U7; those checks are not implied by a green automated smoke.

Copy `docs/staging-release-record.example.json` into the protected release evidence location, replace every placeholder, and validate it before accepting the release:

```sh
bun run staging:record:check <release-record.json>
```

The verifier fails closed unless both Worker UUIDs, the remote smoke, realtime revocation, quotas, all three emergency-switch disable/safety/restore sequences, observability review, rollback rehearsal, and final acceptance are recorded. Every check needs a unique immutable evidence reference with a SHA-256 digest. It also rejects unknown or credential-shaped fields. The workflow's automatically uploaded `staging-deploy-diagnostics-*` artifact is explicitly a candidate diagnostic bundle, never an accepted release record; protected-environment approval and the completed record remain required.

### Emergency switches

`WRITE_ENABLED`, `MINTING_ENABLED`, and `REALTIME_ENABLED` are fail-closed protected environment variables. Change one protected variable at a time and run the deployment workflow so later routine deployments preserve the selected emergency state. Record the prior Worker version and prior variable value before the rehearsal.

- `WRITE_ENABLED=false` rejects document creation, content/structure edits, access grants, ownership changes, claims, and heartbeats with retryable `service_unavailable`. Reads, collaborator removal, claim release, logout, and credential revocation remain available for incident response.
- `MINTING_ENABLED=false` rejects agent-key mint and rotation through both operator and tenant administration. Revocation remains available.
- `REALTIME_ENABLED=false` rejects new streams and closes existing coordinator streams with the documented action frame. Reads and versioned writes remain governed by their own switches.

For each switch, prove the blocked operation, prove the documented safety operation remains available, restore the switch to `true`, redeploy, and prove normal behavior resumes. Attach redacted request IDs, statuses/error codes, both deployment version IDs, and UTC boundaries to the release record. Never attach credentials or document content.

### Observability evidence

The API Worker emits one `http.request.completed` event for every request and returns the same server-generated value in `x-amethyst-request-id` for ordinary HTTP responses. The remote smoke fails if a checked API response omits that header. WebSocket upgrades retain the ID in the server-side event because their immutable upgrade response cannot be reconstructed safely.

In Cloudflare Workers Logs for `amethyst-staging`, filter the release window to `event = http.request.completed` and capture these redacted views:

1. Group by `surface`, `route`, `status`, `outcome`, and `errorCategory`; confirm the health, operator, MCP, REST, and auth surfaces exercised by the release are present.
2. Filter one smoke response's `requestId`; confirm exactly one completion event has the expected method, normalized route, status, environment, and non-negative `latencyMs`.
3. For a REST section update, filter the response's `requestId`; confirm one `operation.completed` event from `layer = coordinator`, one from `layer = section`, and the edge completion event. Confirm applied updates use `outcome = success` and the conflict rehearsal uses `outcome = conflict` at both operation layers. MCP remains edge-correlated only because Agents SDK session props are durable and cannot safely carry per-request metadata.
4. Filter `outcome = server_error`; investigate every event before accepting the release. A rehearsed `service_unavailable` response is expected only inside its recorded kill-switch window.
5. Filter `event = reconciliation.lifecycle` and group by `outcome`. Routine section publication must produce `delivered`; `retry_scheduled`, `discarded_wrong_route`, or `resync_required` require investigation and a documented recovery result. These events intentionally contain no document, section, actor, version, or content identifiers.
6. Inspect the event field set and sampled serialized values. Reject the release if logs contain raw paths, query strings, headers, cookies, keys, tenant/principal/document/section identifiers, Markdown, or exception messages.

Attach screenshots or exported aggregate results, the redacted correlated request ID, query filters, UTC window, and deployed version ID to the release record. Product activation still requires its own evidence before U7 is complete; the facilitator ledger remains authoritative because ordinary traffic cannot prove exercise identity, distinct-participant activation, or absence of operator intervention.

## Rollback

Identify the last verified version from the deployment record, check that no incompatible Durable Object class migration or binding deletion occurred, then run:

```sh
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler rollback <verified-api-version-id> --env staging --message "rollback: <incident-id>"
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler rollback <verified-web-version-id> --config apps/web/dist/server/wrangler.json --message "rollback: <incident-id>"
```

Rollback changes active Worker code but does not roll back Durable Object data. If the candidate changed a Durable Object class lifecycle or removed a bound resource, stop and use a forward repair instead. After rollback, rerun the remote health, authentication, read, and Markdown projection smokes and attach their output to the incident record.

## Stop conditions

Do not deploy or continue rollout when the account is ambiguous, the D1 UUID does not belong to the selected account, a required variable or secret is missing, the local quality gate fails, a committed D1 migration has not been applied, the candidate introduces a non-backward-compatible Durable Object migration, the smoke suite exposes content or credentials in logs, or the previous verified version is not known.
