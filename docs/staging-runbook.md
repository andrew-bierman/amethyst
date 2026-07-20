# Staging runbook

This runbook deliberately does not name or infer a Cloudflare account. Amethyst has more than one locally available account, so the operator must select the intended account explicitly and record the account ID in the protected deployment environment, never in the repository.

## One-time account setup

1. Create a protected GitHub `staging` environment and require approval for deployments.
2. Create the D1 database in that account and retain the returned UUID:

   ```sh
   CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler d1 create amethyst-auth-staging
   ```

3. Configure these protected GitHub environment variables: `CLOUDFLARE_ACCOUNT_ID`, `AMETHYST_D1_DATABASE_ID`, `AMETHYST_D1_DATABASE_NAME` (`amethyst-auth-staging`), `BETTER_AUTH_URL`, `AUTH_EMAIL_FROM`, `AMETHYST_APP_URL`, and `AUTH_BETA_OWNER_EMAILS`.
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

## Rollback

Identify the last verified version from the deployment record, check that no incompatible Durable Object class migration or binding deletion occurred, then run:

```sh
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler rollback <verified-api-version-id> --env staging --message "rollback: <incident-id>"
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler rollback <verified-web-version-id> --config apps/web/dist/server/wrangler.json --message "rollback: <incident-id>"
```

Rollback changes active Worker code but does not roll back Durable Object data. If the candidate changed a Durable Object class lifecycle or removed a bound resource, stop and use a forward repair instead. After rollback, rerun the remote health, authentication, read, and Markdown projection smokes and attach their output to the incident record.

## Stop conditions

Do not deploy or continue rollout when the account is ambiguous, the D1 UUID does not belong to the selected account, a required variable or secret is missing, the local quality gate fails, a committed D1 migration has not been applied, the candidate introduces a non-backward-compatible Durable Object migration, the smoke suite exposes content or credentials in logs, or the previous verified version is not known.
