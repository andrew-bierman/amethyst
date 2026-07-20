# Repository-aware notification delivery (technology rehearsal only)

The product team wants configurable notifications when a technical-planning document becomes review-ready. The initial request proposes email and webhook delivery, per-project preferences, retries, and an audit history.

## Questions the team must answer

- Which existing service owns the ready-state transition and delivery trigger?
- What data is safe to include in a notification without copying the document into another silo?
- How are webhook destinations authenticated, rate-limited, retried, and disabled after repeated failure?
- What consistency guarantee exists between marking a revision ready and recording delivery intent?
- Which parts belong in the first release, and which are explicit non-goals?
- What is the implementation level of effort by service or repository, including tests and rollout?

## Constraints

- The complete document remains Markdown-native and is not embedded in notification payloads.
- A failed destination must not roll back or corrupt the approved document revision.
- Retries must be bounded and idempotent.
- Tenant boundaries apply to preferences, destinations, events, and audit access.
- The team must recommend one architecture and document at least one rejected alternative.

This fixture is deliberately incomplete. Product contributors supply user and rollout requirements; repository-aware contributors must inspect actual code before claiming current-system behavior or effort. Passing this curated rehearsal verifies tooling only and cannot support a U8 product decision.
