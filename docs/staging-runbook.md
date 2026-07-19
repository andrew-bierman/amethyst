# Staging runbook

This runbook deliberately does not name or infer a Cloudflare account. Amethyst has more than one locally available account, so the operator must select the intended account explicitly and record the account ID in the protected deployment environment, never in the repository.

## One-time account setup

1. Create a protected GitHub `staging` environment and require approval for deployments.
2. Set `CLOUDFLARE_ACCOUNT_ID` to the explicitly selected account and `CLOUDFLARE_API_TOKEN` to a least-privilege Workers deployment token in that environment.
3. Authenticate Wrangler against that same account and provision the required Worker secret:

   ```sh
   CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler secret put ADMIN_SECRET --env staging
   ```

4. Confirm `bunx wrangler whoami` reports the selected account before any first deployment. Stop if the account name or ID differs from the deployment record.

`wrangler.jsonc` declares `ADMIN_SECRET` as required, so current Wrangler releases reject development or deployment when it is absent. Raw operator, API, invite, browser-session, and CSRF secrets must never enter CI output or a deployment record.

## Release procedure

From a clean checkout of the candidate revision:

```sh
bun install --frozen-lockfile
bun run check
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler deploy --env staging
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler deployments list --env staging
bun run --cwd apps/web build:staging
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler deploy --cwd apps/web
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler deployments list --config apps/web/dist/server/wrangler.json
```

Deploy the API first because the web Worker has a service binding to `amethyst-staging`. Record the git revision, both Worker version IDs and deployment IDs, selected account, operator, and UTC time. A release is not accepted until the remote smoke suite proves health, MCP discovery, authenticated document/section lifecycle, Markdown fidelity, browser invite exchange, realtime replay and revocation, quotas, and kill switches without logging document content.

## Rollback

Identify the last verified version from the deployment record, check that no incompatible Durable Object class migration or binding deletion occurred, then run:

```sh
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler rollback <verified-api-version-id> --env staging --message "rollback: <incident-id>"
CLOUDFLARE_ACCOUNT_ID=<selected-account-id> bunx wrangler rollback <verified-web-version-id> --config apps/web/dist/server/wrangler.json --message "rollback: <incident-id>"
```

Rollback changes active Worker code but does not roll back Durable Object data. If the candidate changed a Durable Object class lifecycle or removed a bound resource, stop and use a forward repair instead. After rollback, rerun the remote health, authentication, read, and Markdown projection smokes and attach their output to the incident record.

## Stop conditions

Do not deploy or continue rollout when the account is ambiguous, a required secret is missing, the local quality gate fails, the candidate introduces a non-backward-compatible Durable Object migration, the smoke suite exposes content or credentials in logs, or the previous verified version is not known.
