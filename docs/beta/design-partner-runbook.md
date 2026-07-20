# Design-partner exercise

## Objective

Test the first buyer workflow: an engineering lead coordinates product context, repository-aware engineering analysis, and human review into one portable technical-planning artifact. This is a product exercise, not a feature tour.

## Participants and surfaces

- Engineering lead: owns the document and final review decision.
- Product contributor: supplies requirements and constraints through the web client.
- Repository-aware engineer or agent: investigates the codebase and contributes architecture, risk, and level-of-effort findings through MCP.
- Second engineer: reviews or challenges one section through web, REST, or SDK so at least two contribution surfaces are authoritative.
- Facilitator: issues credentials/invitations, timestamps the exercise, introduces recovery scenarios, and does not edit the artifact.

Tenant/deployment provisioning and credential/invitation issuance are pre-session setup. Intervention counting begins when the lead receives the onboarding guide. The exercise is invalid if the facilitator then performs ordinary onboarding, edits content, translates between formats, or tells participants which text to write.

## Planning brief

The design-partner proof must use a partner-owned real initiative with its naturally fragmented starting inputs frozen before the session. [architecture-planning-brief.md](../../test/fixtures/beta/architecture-planning-brief.md) is only a technology rehearsal and cannot support a `proceed` decision. The initiative must require repository inspection and a decision, not mere transcription.

The finished artifact must contain:

1. Executive summary and recommendation.
2. Product requirements and explicit non-goals.
3. Current-system evidence from the repository.
4. Proposed architecture and alternatives.
5. Risks, unknowns, and dependencies.
6. Level-of-effort breakdown with assumptions.
7. Rollout and validation plan.

## Before the session

- Verify the selected staging deployment and attach its deployment record.
- Create an isolated beta tenant and exercise ID. This does not count as participant onboarding.
- Issue unique, least-privilege participant credentials or invitations through the normal onboarding path. Record credential IDs, owner, role, expiry, and revocation status in a private manifest; never record secret values.
- Confirm the facilitator can observe metadata-only events without document content.
- Pre-register a comparable recent workflow: every system, transfer/re-entry step, artifact count, elapsed duration, and active lead integration minutes. If no defensible comparison exists, the exercise may discover failures but cannot support `proceed`.
- Obtain participant consent for metadata collection. Use exercise-scoped pseudonyms in the ledger and report. Store raw evidence privately with named viewers and a partner-approved deletion date; GitHub issues contain only redacted summaries and access-controlled links approved by the partner.
- Give participants only the onboarding guide, exercise brief, and their normal tools.

## Exercise protocol

### 1. Start and activate

The lead creates and structures the document through MCP, REST, or SDK because the current web client does not expose owner creation or role administration. The facilitator may issue browser invitations but may not structure content. Contributors self-claim sections. Start the activation timer when the lead receives onboarding. Activation ends only when a second distinct participant using a second distinct surface persists a contribution. Record every request for operator help.

### 2. Contribute in parallel

The product contributor writes requirements in the web client. The repository-aware contributor investigates the real codebase and writes findings through MCP. A second engineer is optional unless the partner's real workflow needs one. Participants may coordinate, but every intended contribution must enter through its author's assigned surface. Files, pasted text, chat summaries, screen-reading, verbal dictation, or human re-entry of another participant's work count as manual handoffs and fail consolidation.

### 3. Reconcile the natural workflow

Time every lead integration action from the first persisted contribution: edits, correction requests, relays, retranscription, and harmonization. When contributors state their work is complete, record `beta.final_contribution`. The lead reviews only the shared document and complete Markdown projection. Stop post-final reconciliation when the lead declares the artifact ready for independent review.

### 4. Independent handoff review

An intended recipient who did not author the artifact reviews the Markdown for the stated destination workflow. They record accept/reject, reconstruction required, destination-specific manual steps, and missing context. Actual publication is optional; independent acceptance without reconstruction is required.

### 5. Run the resilience appendix

Run this only after the natural workflow and handoff are scored so injected faults cannot contaminate product timing or repeat intent.

- Stale edit: on a named MCP/REST section, retain base version A, persist another edit as version B, submit the held edit against A, and record the exact response, participant interpretation, re-read/retry action, resulting revision, and preservation of both intended contributions.
- Disconnect: on a named surface, block all network operations for a recorded duration after a read and before an attempted write. Record the observable failure, restore connectivity, and require the contributor to recover using product guidance. Prove current-state re-read/reconciliation before persistence and verify no accepted intent was lost.

### 6. Debrief and close out

Ask before discussing roadmap ideas:

1. Where did you hesitate or leave Amethyst?
2. What information did you still exchange outside the shared document?
3. What did you expect an agent or human to see that they could not?
4. Did any edit appear lost, duplicated, or surprising?
5. What manual work remains before this can enter your destination system?
6. Compared with your normal workflow, what reconciliation work disappeared or increased?
7. Name the next real planning artifact you would—or would not—run this way.

After the debrief, revoke every exercise credential and outstanding invite, verify subsequent use is rejected, and update the private manifest. Ask the partner whether to retain or delete the tenant, document, canonical Markdown, and raw evidence; record the decision and deletion deadline.

## Decision rule

- `proceed`: one independently accepted review-ready Markdown artifact, zero manual handoffs, successful stale/disconnect recovery, at least two distinct participants on two contribution surfaces, no regression against the pre-registered baseline plus a material reduction in manual integration, and concrete repeat intent.
- `revise`: the workflow is valuable but a specific product failure prevents unassisted repetition. Create prioritized findings before another exercise.
- `narrow`: the team completes the technology demo but the engineering lead would not replace the fragmented handoff for this workflow.
- `inconclusive`: infrastructure, missing evidence, invalid comparison, or incomplete participation prevents a product decision.
- `invalid`: facilitator intervention, consent/evidence breach, or protocol deviation makes the result unusable. Invalid and inconclusive exercises never count toward `proceed` or `narrow`.

Never label an exercise `proceed` solely because collaboration, CRDT convergence, MCP calls, or the editor worked technically.
