# Residual Review Findings

Source: `ce-code-review` run `20260718-161239-3a8bda7d`, against plan `docs/plans/2026-07-18-001-feat-amethyst-backend-plan.md`, branch `feat/amethyst-backend` at commit `f15f1f6`.

No issue tracker is configured for this repository (no remote, no documented tracker), so these actionable findings — flagged `downstream-resolver` but not auto-applied by the LFG pipeline's review-followup step — are recorded here as the durable sink, per the tracker-defer fallback chain's `no_sink` outcome.

## Residual Review Findings

- **P0** — `wrangler.jsonc:14` — Real-looking default `ADMIN_SECRET` committed in wrangler.jsonc grants key-minting bypass if never overridden. Not auto-applied because it's a security-posture/deployment-workflow change needing a decision (e.g., whether local dev should require a `.dev.vars` file). Suggested fix: remove the committed value (or replace with an obviously-invalid placeholder) so a deployment that never runs `wrangler secret put ADMIN_SECRET` fails closed instead of silently accepting the committed value.
- **P1** — `src/durable-objects/section-do.ts:203` — Compaction retention floor is never verified to survive a hibernation/eviction cycle. Not auto-applied because it was flagged by a single reviewer (testing) without cross-persona corroboration at its confidence anchor. Suggested fix: extend the existing "baseVersion older than the retention floor is rejected" test in `test/load/scale-harness.test.ts` to call `evictDurableObject(stub)` after the compaction ticks, then assert `BaseVersionTooStaleError` still fires from the rehydrated floor.
- **P2** — `src/durable-objects/document-coordinator-do.ts:509` — Coordinator's alarm-lapse-then-reschedule path has no test proving the alarm actually restarts. Not auto-applied (single-reviewer finding, same reason as above). Suggested fix: after the existing disconnect-sweep test's roster fully lapses, call `stub.heartbeat` again, force a second `runDurableObjectAlarm`, and assert the sweep still fires and reschedules.
- **P3** — `src/durable-objects/document-coordinator-do.ts:254` — Bootstrap-collaborator-check block duplicated verbatim in `addCollaborator` and `setTitle`. Not auto-applied (single-reviewer finding, same reason as above). Suggested fix: extract the 3-line "skip the check while the collaborator list is empty" block into a private `#assertCollaboratorOrBootstrap(state, callerAgentId)` helper used by both methods.

Full review detail (all 20 findings, triage groups, coverage notes) is in the run artifact at `/tmp/compound-engineering/ce-code-review/20260718-161239-3a8bda7d/` (local machine only, not committed to this repo).
