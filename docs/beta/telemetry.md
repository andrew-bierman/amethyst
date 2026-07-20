# Beta measurement contract

Amethyst's beta succeeds when a technical team reaches one review-ready Markdown artifact with less reconciliation than its normal fragmented workflow. Editor activity, document size, or raw tool-call volume are diagnostics, not success metrics.

## Required measures

| Measure | Start | Stop | Pass signal |
|---|---|---|---|
| Activation | Lead creates the exercise document | A second distinct contribution surface produces a persisted contribution | Completed without operator help beyond issuing credentials or invitations |
| Consolidation | First contribution begins | Lead confirms one complete Markdown artifact contains all intended contributions | No intermediate Word, PDF, HTML, or separate Markdown file is manually collected |
| Integration effort | First intended contribution lands | Lead declares the artifact review-ready | Every lead edit, correction request, relay, and harmonization action is timed; total effort does not regress from the comparison workflow |
| Post-final reconciliation | Final intended contribution lands | Lead declares the artifact review-ready | Reported separately from total integration effort so early cleanup cannot disappear from measurement |
| Recovery | A stale edit or disconnect is deliberately introduced | Contributor resumes from current state | No accepted contribution is silently lost and the participant can describe the recovery action |
| Completion | Independent intended recipient begins review | Recipient records the handoff decision | Artifact is usable for destination-specific publication without reconstructing engineering input |
| Repeat intent | Debrief | Lead answers the repeat-use question | Lead identifies a concrete next planning document they would use Amethyst for |

## Event vocabulary

The required source of truth is the versioned facilitator event ledger in `event-ledger-template.csv`, reconciled against available structured product events and deployment logs after the exercise. Ledger timestamps use UTC and every entry carries the exercise ID. A missing interval, unmatched product event, or clock ambiguity makes the affected measure inconclusive rather than zero. Never log document content, Markdown fragments, API keys, invite tokens, cookies, CSRF tokens, email addresses, repository names, or raw request bodies.

| Event | Required fields | Meaning |
|---|---|---|
| `beta.exercise_started` | `exerciseId`, `tenantId`, `documentId`, `leadId`, `occurredAt` | Measurement boundary begins |
| `beta.surface_joined` | `exerciseId`, `surface`, `participantId`, `occurredAt` | A distinct web, MCP, REST, or SDK surface joins |
| `beta.contribution_persisted` | `exerciseId`, `surface`, `participantId`, `sectionId`, `documentRevision`, `occurredAt` | A contribution is durable; content is excluded |
| `beta.integration_action` | `exerciseId`, `participantId`, `actionKind`, `elapsedMs`, `occurredAt` | Lead edit, correction request, retranscription, or harmonization work |
| `beta.recovery_started` | `exerciseId`, `failureKind`, `participantId`, `occurredAt` | Stale edit, disconnect, revocation, or gap is introduced or encountered |
| `beta.recovery_completed` | `exerciseId`, `failureKind`, `outcome`, `elapsedMs`, `occurredAt` | Recovery ends with `recovered`, `lost`, or `abandoned` |
| `beta.final_contribution` | `exerciseId`, `documentRevision`, `occurredAt` | Lead confirms all intended inputs have arrived |
| `beta.review_ready` | `exerciseId`, `documentRevision`, `elapsedSinceFirstMs`, `elapsedSinceFinalMs`, `activeIntegrationMs`, `activeReconciliationMs`, `manualHandoffCount`, `occurredAt` | Integration and reconciliation boundaries end |
| `beta.exercise_completed` | `exerciseId`, `outcome`, `repeatIntent`, `occurredAt` | Exercise closes as `proceed`, `revise`, `narrow`, `inconclusive`, or `invalid` |

`leadId` and `participantId` are exercise-scoped pseudonyms from the consented facilitator manifest. They are evidence labels, not authenticated document principals and never grant document authority.

`surface` is one of `web`, `mcp`, `rest`, or `sdk`. A surface counts only after it persists or reads authoritative shared state; opening a page or listing MCP tools does not count as contribution.
Surface attribution is diagnostic and corroborative: SDK identification is a client header, not a security boundary or final activation verdict.

Operator deletion of an exercise is irreversible and requires a reason. Export and reconcile the evidence first; deletion frees the document association and retains only a bounded, content-free audit tombstone with the exercise/document IDs, operator, reason, and timestamp.

## Derived metrics

- `activated`: at least two distinct participants using two distinct surfaces persisted contributions for the same exercise.
- `consolidated`: `manualHandoffCount` is zero and an independent intended recipient accepts the complete Markdown projection. A manual handoff includes files, pasted text, chat summaries, screen-reading, verbal dictation, or any human re-entry of another participant's intended contribution.
- `integration_minutes`: sum of all `beta.integration_action.elapsedMs` values from the first contribution onward.
- `reconciliation_minutes`: `elapsedSinceFinalMs / 60000`.
- `active_reconciliation_minutes`: facilitator-observed active correction time, excluding waiting and debrief.
- `recovery_success_rate`: recovered scenarios divided by deliberately attempted scenarios.
- `repeat_intent`: yes only when the lead names the artifact owner, expected start window, and why they would repeat without a facilitator. An explicit rejection is valid evidence and a failed repeat-intent outcome.

## Interpretation guardrails

- One exercise tests a pre-registered comparison and creates a failure inventory; it does not establish statistical product-market fit or repeat behavior.
- A technically successful exercise fails product proof if the lead still gathers separate artifacts manually.
- A fast exercise fails correctness proof if any contribution is silently lost or the final Markdown is incomplete.
- Participants' normal tools are part of the experiment. Do not rescue the exercise by moving everyone into one preferred client.
- Operator interventions after credential or invitation issuance are recorded as activation failures even if the exercise eventually completes.
