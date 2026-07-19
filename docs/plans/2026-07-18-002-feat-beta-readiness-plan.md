---
title: Amethyst Beta Readiness - Plan
type: feat
date: 2026-07-18
topic: beta-readiness
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
execution: code
deepened: 2026-07-18
---

# Amethyst Beta Readiness - Plan

## Goal Capsule

- **Objective:** Deliver a private beta in which an engineering lead can coordinate human and repository-aware agent contributions in one live technical-planning document and leave with review-ready Markdown.
- **Product authority:** The Product Contract below defines beta behavior and scope. Planning may choose implementation details but must not turn Amethyst into a destination knowledge silo.
- **Open blockers:** None block planning. Framework, service topology, storage allocation, coverage thresholds, and rollout sequencing are deferred to technical planning.

---

## Product Contract

### Summary

Amethyst will provide a neutral collaboration layer where humans and agents safely contribute to a shared technical-planning artifact through their existing tools. The live document remains structurally collaborative while its content is continuously available as portable, review-ready Markdown.

### Problem Frame

Engineering planning fragments across Confluence, SharePoint, Word, Markdown, HTML, PDF, and isolated AI chats. Product teams author requirements in one system, engineers investigate different repositories with different coding agents, and leadership expects a coherent human-readable result.

The engineering lead becomes the integration layer: collecting artifacts, converting formats, reconciling overlapping work, and republishing the result. Existing connectors often rewrite whole documents, damage formatting, or cannot represent destination-specific blocks. Export produces a disconnected snapshot rather than a live shared artifact.

### Key Decisions

- **Neutral collaboration layer, not destination silo** (session-settled: user-directed — chosen over competing with Notion, Confluence, or Obsidian as the canonical organizational workspace: teams should collaborate in Amethyst and publish wherever they already work). Amethyst may store live documents, but storage is infrastructure rather than the lock-in mechanism or primary value proposition.
- **Structured live state with portable Markdown content** (session-settled: user-approved — chosen over a single raw-text collaboration model: structural identity and CRDT history reduce conflicts and context bloat while Markdown remains the universal representation available to clients). Collaboration metadata may remain Amethyst-specific or travel through an optional sidecar.
- **Backend and data layer are the product foundation** (session-settled: user-directed — chosen over making the first-party editor the product boundary: MCP, APIs, CLIs, SDKs, connectors, and first-party clients must share the same document capabilities).
- **Engineering planning is the first workflow** (session-settled: user-directed — chosen over a broad knowledge-work launch: an engineering lead coordinates product requirements, engineers, and repository-aware agents into a review-ready technical artifact).
- **Review-ready Markdown is the beta completion boundary** (session-settled: user-approved — chosen over solving final publication and bidirectional destination sync: a human or final agent may translate the artifact into Confluence or another organizational system).

### Actors

- A1. **Engineering lead** — creates and owns the planning document, invites contributors, coordinates investigation, reviews the result, and publishes the final artifact elsewhere.
- A2. **Engineer** — contributes feasibility, level-of-effort, risks, or architecture findings from the repository and tools they already use.
- A3. **Repository-aware agent** — reads and updates only the relevant document sections through MCP or another supported client while grounding its contribution in a local codebase.
- A4. **Product manager** — contributes requirements or reviews the shared document through a human or AI client.
- A5. **Executive or reviewer** — reads the current human-readable document and its summary without needing an agent tool.
- A6. **Publishing adapter or agent** — converts review-ready Markdown into a destination-specific representation after Amethyst collaboration is complete.

### Requirements

**Collaboration correctness**

- R1. Concurrent contributions to the same section must converge without silently overwriting non-conflicting work.
- R2. Stale or temporarily offline contributors must either merge safely or receive a clear recovery path that preserves the current live document.
- R3. Claims, presence, change notifications, version history, and recovery behavior must make concurrent work understandable without turning claims into hard locks.
- R4. A participant must be able to read or subscribe to a relevant section without loading unrelated section content.
- R5. Authorization must prevent non-collaborators from discovering or modifying protected document content.

**Portable document fidelity**

- R6. Every live document and section must have a deterministic Markdown representation tied to the same observable version as its structured representation.
- R7. CommonMark and the supported GitHub-Flavored Markdown subset must round-trip semantically through structured collaboration.
- R8. Unsupported Markdown constructs must be preserved, flattened with an explicit warning, or rejected; they must never disappear silently.
- R9. The product must distinguish portable Markdown content from Amethyst-specific collaboration metadata such as identities, comments, claims, permissions, and CRDT history.
- R10. An engineering lead must be able to obtain one complete, review-ready Markdown artifact without manually collecting intermediate Word, PDF, HTML, or separate Markdown files.

**Universal participation**

- R11. The beta must support remote MCP participation for repository-aware agents through a documented, secure onboarding path.
- R12. A public API contract must expose the platform's document and collaboration capabilities without requiring clients to understand CRDT internals.
- R13. Transport adapters must apply the same authentication, authorization, version, validation, and error semantics rather than implementing separate business rules.
- R14. The first-party web client must let humans create, read, edit, review, and share a live document while showing enough collaboration state to understand agent activity.
- R15. The first-party editor must expose the Markdown representation without expanding into a general knowledge-base, database, or project-management product.
- R16. Thin clients such as a CLI or generated SDK must be possible from the public contract without copying domain behavior into each client.

**Beta operability**

- R17. A new engineering lead must be able to create a document, connect an agent client, invite another collaborator, and receive contributions through at least two distinct participation surfaces.
- R18. The hosted beta must use production secrets, explicit environment configuration, repeatable deployment, and observable health and error signals.
- R19. Automated quality gates must cover type safety, linting, runtime tests, and measured coverage for correctness-critical paths.
- R20. Beta documentation must include the engineering-planning golden path, supported Markdown behavior, known fidelity limits, security model, and recovery behavior.
- R21. Every persisted document, human session, browser capability, and agent credential must belong to exactly one tenant; tenant identity is explicit and never inferred from a client-supplied document identifier.
- R22. A principal authenticated in one tenant must receive the same non-disclosing not-found response for another tenant's resources as for nonexistent resources, even if its subject identifier matches a principal in that tenant.
- R23. Better Auth organization membership governs tenant-level human administration, while coordinator owner/editor/viewer roles remain the sole authority for document content; neither layer may implicitly grant the other's permissions.
- R24. Existing private-beta documents and credentials must migrate into one explicit legacy tenant without changing document contents, versions, or live credential hashes.

### Key Flows

- F1. **Start a technical-planning document**
  - **Trigger:** An engineering lead receives product requirements that need repository-grounded engineering analysis.
  - **Actors:** A1, A4
  - **Steps:** The lead creates the document, establishes its sections, adds collaborators, and shares the human and agent participation paths.
  - **Outcome:** One live artifact becomes the agreed engineering collaboration surface.
  - **Covered by:** R5, R14, R17
- F2. **Contribute from engineering tools**
  - **Trigger:** An engineer needs to investigate a repository and add feasibility, risk, architecture, or level-of-effort findings.
  - **Actors:** A2, A3
  - **Steps:** The engineer connects their repository-aware agent, discovers the document structure, claims or selects a relevant section, reads only needed context, and submits an update.
  - **Outcome:** The contribution appears in the shared document without a separate artifact handoff.
  - **Covered by:** R1, R3, R4, R11, R13
- F3. **Collaborate concurrently**
  - **Trigger:** Multiple humans or agents work in the same document or section from different clients.
  - **Actors:** A1, A2, A3, A4
  - **Steps:** Participants observe activity, make edits from their own base versions, receive changes, and recover from stale or conflicting work without silent loss.
  - **Outcome:** The document converges and participants can understand what changed.
  - **Covered by:** R1, R2, R3, R5
- F4. **Review and publish onward**
  - **Trigger:** Engineering contributions are complete enough for product or executive review.
  - **Actors:** A1, A4, A5, A6
  - **Steps:** The lead reviews the complete artifact in the web client, inspects its Markdown representation, marks it ready, and hands it to a human or adapter for destination-specific publication.
  - **Outcome:** The team retains review-ready Markdown and can publish it without reconstructing engineering work from scattered sources.
  - **Covered by:** R6, R8, R9, R10, R14, R20

### Acceptance Examples

- AE1. **Covers R1, R2, R3.** Given two agents that read the same section version, when they submit non-overlapping changes concurrently, then both changes appear in the converged Markdown and neither agent's contribution is silently dropped.
- AE2. **Covers R2.** Given an agent whose base version is outside the retained history window, when it attempts an update, then Amethyst rejects the stale update with instructions to re-read and retry while leaving the live document unchanged.
- AE3. **Covers R4, R5.** Given a protected 50-section document, when a collaborator reads section 3, then the response contains section 3 only; when a non-collaborator attempts the same operation, no content is disclosed.
- AE4. **Covers R6, R7, R8.** Given a document containing supported GFM and an unsupported preserved construct, when collaborators edit supported neighboring content, then the Markdown representation remains semantically valid and the unsupported construct is not silently lost.
- AE5. **Covers R10, R17.** Given a lead, an engineer using a coding agent, and a second participant using the web client, when they complete an architecture and level-of-effort review, then the lead obtains one complete Markdown artifact without collecting intermediate files.
- AE6. **Covers R11, R13.** Given the same authenticated identity and document version, when equivalent operations are performed through MCP and the public API, then authorization, validation, versioning, and error behavior are consistent.
- AE7. **Covers R18, R19.** Given a proposed beta release, when the release pipeline runs, then secrets are not sourced from committed development variables and all required quality gates must pass before deployment.
- AE8. **Covers R21-R24.** Given two organizations containing users or agents with the same external subject label, when either principal lists, guesses, reads, subscribes to, or mutates the other tenant's document, then no resource metadata or content is disclosed and the cross-tenant attempt is indistinguishable from a nonexistent resource.

### Success Criteria

- An engineering lead activates by creating a document and receiving contributions through at least two distinct clients or agent tools.
- A beta team reaches review-ready Markdown without manually collecting Word, PDF, HTML, or separate Markdown artifacts.
- Reconciliation time between the final contribution and a publishable artifact can be measured and decreases from the baseline captured with beta users.
- Multi-participant documents reach an explicit ready-to-publish state without silent content loss.
- Engineering leads return to start another planning document within 30 days.

### Scope Boundaries

**Deferred for later**

- Bidirectional synchronization with Confluence, Notion, Google Docs, or SharePoint.
- Destination-specific publishing adapters, Notion integrations, a ChatGPT app, native Swift clients, and broad connector coverage.
- Rich comments, suggestions, or review workflows beyond what the first beta needs to understand contributions.
- Additional Markdown dialects or proprietary extensions beyond the documented supported set.

**Outside this product's identity**

- Replacing Confluence, Notion, SharePoint, or Obsidian as an organization's canonical knowledge silo.
- Reproducing proprietary databases, arbitrary blocks, workflow orchestration, or project-management features.
- Guaranteeing byte-for-byte formatting preservation after structured collaborative edits; semantic Markdown fidelity is the promise.
- Merging Amethyst and OpenMemory into one product. They may integrate while remaining independently useful.

### Dependencies and Assumptions

- The initial buyer and adoption owner is an engineering lead coordinating a cross-functional technical-planning artifact.
- MCP-capable coding agents are common enough among beta teams that a secure remote MCP path can drive activation.
- Markdown is an effective interchange format even when the destination platform requires a separate conversion step.
- Collaboration metadata does not need to survive in plain Markdown for content portability to create value.
- The first beta can establish baseline reconciliation effort through telemetry and design-partner interviews rather than relying on a pre-existing quantitative baseline.

### Outstanding Questions

**Deferred to Planning**

- Which parts of the current backend can be hardened in place, and which require structural change to support the public API and first-party editor?
- Should the external MCP transport remain stateful per session or move to a stateless adapter over shared domain operations?
- What public contract and client-generation approach best serves TypeScript, CLI, Swift, and third-party clients without coupling the platform to one framework?
- How should Durable Object SQLite, D1, and R2 divide live state, global metadata, assets, and derived snapshots?
- What measurable coverage and performance thresholds are appropriate for the private beta?
- What is the smallest first-party web experience that proves human participation without becoming an editor-platform project?

### Sources and Research

- Existing implementation and architecture: `README.md`, `src/`, `test/`, `wrangler.jsonc`, and `docs/plans/2026-07-18-001-feat-amethyst-backend-plan.md`.
- Cloudflare guidance for collaborative state and storage roles: Durable Objects, D1, and R2 documentation.
- Current adjacent products: Composer and MarkDocs provide real-time Markdown collaboration and MCP, establishing that Amethyst must differentiate through neutral infrastructure, multi-client correctness, and engineering workflow rather than the category claim alone.
- Current destination behavior: Notion imports Markdown as pages; Confluence Cloud converts or delegates Markdown handling rather than maintaining Markdown as its live canonical representation.

---

## Planning Contract

### Product Contract Preservation

Product Contract extended by explicit product direction to include multi-tenant human authentication. The addition does not expand destination sync, proprietary-editor parity, or OpenMemory integration into the beta.

### Key Technical Decisions

- **KTD1 — Harden the current backend in place before adding surfaces.** The existing Worker, registry, document coordinator, section Durable Objects, MCP tools, and 122-test runtime suite are the starting point. The beta plan extends these components rather than replacing proven CRDT behavior during a platform rewrite.
- **KTD2 — One transport-neutral application layer feeds REST and MCP** (session-settled: user-directed — chosen over independent business logic in every client: tooling breadth must come from one backend and data layer). Shared schemas, authorization context, errors, and document operations live outside transport registration; REST and MCP adapt requests to that layer.
- **KTD3 — Use Elysia on the Cloudflare Worker boundary and Eden Treaty for first-party TypeScript interfaces, while retaining versioned OpenAPI for language-neutral clients** (revised by explicit product direction). The Elysia route tree is the zero-generation TypeScript contract for web, CLI, MCP adapters, and plugins. OpenAPI remains checked in for Swift, Python, external integrations, and compatibility review. Durable Objects and the transport-neutral application layer remain authoritative. Workerd verification uses Elysia's dynamic mode because runtime string code generation is prohibited in the test isolate.
- **KTD4 — Durable Object SQLite remains authoritative for live collaboration state; D1 owns human identity and organization relations.** Per-section Yjs state remains in `SectionDurableObject`; document structure, tenant identity, collaboration state, and content access enforcement remain in `DocumentCoordinatorDurableObject`; the registry remains the discovery and agent-credential projection. Better Auth core and organization tables use D1 because organization membership is relational account state, not live document state. R2 remains deferred until attachments or large immutable import/export objects exist.
- **KTD5 — Markdown is a versioned projection, not a second mutable authority** (session-settled: user-approved — chosen over raw `Y.Text` as the entire live model: structure reduces conflict and context bloat while Markdown remains portable). Section Markdown is serialized from the Yjs/ProseMirror state; whole-document Markdown is assembled from ordered sections at a captured document revision and may be cached, but clients never write a separately persisted full-document blob.
- **KTD6 — Preserve section isolation; expose block structure without making every block a Durable Object.** A section is the routing, context, and persistence boundary. ProseMirror nodes provide block-level structure within a section. Stable collaboration metadata remains outside plain Markdown unless an explicit sidecar is requested.
- **KTD7 — Better Auth owns human authentication and organization membership; Amethyst retains tenant-owned agent credentials and document capabilities.** Human sessions use Better Auth with the organization plugin. Agent keys remain returned once and stored only as salted hashes, but gain an immutable tenant owner and are administered only by authorized tenant owners/admins. Better Auth organization roles never bypass coordinator document roles, and agent keys never masquerade as human sessions.
- **KTD8 — The first-party editor is a separate client application over the public contract.** It may share generated types and the versioned API client, but it does not import Durable Object implementations or create a private backend path. Milkdown is the preferred collaborative Markdown editor candidate because it aligns with the current ProseMirror/Yjs representation; execution begins with a compatibility spike before committing the UI to it.
- **KTD9 — Stage before production and require evidence before deployment.** Wrangler environments, required secrets, CI quality gates, structured observability, and a remote MCP/web smoke suite precede any production deployment. The Cloudflare account remains an explicit operator choice because two accounts are configured locally.
- **KTD10 — The coordinator is the sole document authorization authority; the registry is a derived discovery projection.** Document creation, invitation, removal, and role changes use idempotent operation IDs. Coordinator mutation takes effect first, registry projection follows through retryable reconciliation, and stale registry data never grants access or discloses protected metadata.
- **KTD11 — Documents use a minimal owner/editor/viewer capability model.** Creation establishes an owner. Only owners administer membership, transfer ownership, delete or reorder structure, and mark a revision ready; editors contribute content and coordination state; viewers read and subscribe. The last owner cannot be removed without a transfer, and destructive agent actions require owner authority rather than ordinary collaborator status.
- **KTD12 — Browser identity uses short-lived, server-managed sessions, not raw API keys in JavaScript.** Non-browser clients retain API keys. The web client exchanges an expiring invite or operator-issued bootstrap credential for an `HttpOnly`, `Secure`, `SameSite` session; same-origin deployment, CSRF protection, a strict CORS allowlist, logout, rotation, and revocation are part of the boundary.
- **KTD13 — Realtime is a versioned public protocol with revocation and recovery semantics.** The beta uses authenticated versioned writes plus a server-owned notification stream; clients do not receive raw Yjs authority. Events cover content, structure, membership, claims, presence, and lifecycle state, carry ordered cursors, and define replay, gap detection, resync, bounded buffering, expiry, and forced closure on access revocation.
- **KTD14 — A document revision is a coordinator-owned ordered manifest of section versions.** The coordinator advances a monotonic revision for every content or structure mutation and records the ordered section-version manifest needed to reproduce its Markdown projection. Marking ready records owner, time, and an immutable approved revision; later mutation reopens the draft without changing the approved snapshot.
- **KTD15 — Capability parity is explicit rather than assumed.** A checked-in operation matrix identifies which actions must exist in MCP, REST, web, and generated SDK surfaces and which are intentionally human-only or deferred. Contract tests are table-driven from the matrix so an omitted agent capability or inconsistent authorization/error path fails verification.
- **KTD16 — Stored Markdown fidelity and browser rendering safety are separate projections.** Canonical Markdown preserves documented raw constructs, while the first-party renderer sanitizes hostile HTML, URLs, images, and embeds under a restrictive Content Security Policy. Sanitization never mutates the exported Markdown authority.
- **KTD17 — Tenant identity is part of authoritative routing, not request decoration.** Document initialization persists an immutable tenant ID; coordinator calls assert the caller tenant before collaborator capability checks; registry keys are tenant-qualified; deterministic document IDs include the tenant; browser sessions and realtime admission carry the same tenant. Existing state migrates idempotently to a reserved legacy tenant. A client-provided active organization is never accepted without Better Auth membership verification.

### High-Level Technical Design

The diagrams are directional planning guidance, not implementation specifications.

**Authority and client fan-out**

```mermaid
flowchart TB
  Web[First-party web client] --> API[Versioned public API]
  CLI[CLI and generated SDK] --> API
  Apps[Third-party and future clients] --> API
  Agents[MCP clients] --> MCP[Remote MCP transport]
  API --> App[Shared application operations]
  MCP --> App
  App --> Registry[Registry DO]
  App --> Coordinator[Document coordinator DO]
  Coordinator --> Sections[Section DOs]
  Sections --> Live[(Yjs and DO SQLite)]
  Coordinator --> Projection[Versioned Markdown projection]
  Sections --> Projection
  API --> Stream[Authenticated realtime gateway]
  Stream --> Coordinator
  Stream --> Sections
```

**Document contribution sequence**

```mermaid
sequenceDiagram
  participant C as Client
  participant T as REST or MCP adapter
  participant A as Application operation
  participant D as Document coordinator
  participant S as Section DO
  C->>T: authenticated read
  T->>A: identity plus validated input
  A->>D: authorize and route
  D->>S: read section
  S-->>C: markdown plus base version
  C->>T: update from base version
  T->>A: same operation contract
  A->>D: authorize and route
  D->>S: merge against live state
  S-->>C: merged markdown plus new version
```

**Beta artifact lifecycle**

```mermaid
stateDiagram-v2
  [*] --> Draft: lead creates document
  Draft --> Collaborating: another participant contributes
  Collaborating --> Collaborating: humans and agents merge changes
  Collaborating --> Ready: lead marks review-ready
  Ready --> Collaborating: new contribution reopens work
  Ready --> PublishedElsewhere: human or adapter publishes Markdown
  PublishedElsewhere --> [*]
```

### Architecture Boundaries

- `src/crdt/` owns Markdown parsing, structured representation, version reconstruction, and convergence.
- `src/durable-objects/` owns authoritative live state, persistence, routing, access enforcement, presence, claims, and change broadcasts.
- `src/application/` will own transport-neutral document use cases, identity context, validation results, and public error mapping.
- `src/contracts/` will own request/response schemas and the generated OpenAPI source consumed by external clients.
- `src/http/` will own health, administration, REST routing, authentication extraction, and response serialization.
- `src/mcp/` will remain an adapter over application operations rather than a second domain layer.
- `packages/sdk/` will contain the generated or generated-plus-handwritten TypeScript client.
- `apps/web/` will contain the first-party human client and consume only the public API/SDK.

### Capability and Trust Boundaries

| Capability | MCP agent | REST/SDK | Web | Authority |
|---|---|---|---|---|
| Discover/read/update sections | Required | Required | Required | Role plus coordinator |
| Claims, presence, change recovery | Required | Required | Required | Role plus realtime protocol |
| Complete current Markdown | Required | Required | Required | Document revision manifest |
| Retrieve approved ready revision | Required for authorized agents | Required | Required | Owner-approved revision |
| Invite/remove/role/ownership | Owner-capable tools only | Owner only | Owner only | Coordinator membership |
| Mark ready or reopen | Owner-capable tool with explicit intent | Owner only | Owner only | Lifecycle revision |
| Mint/rotate/revoke global credentials | Never | Separate operator plane | Never | Environment-scoped operator |
| Destination publication | Deferred | Deferred | Human handoff only | Outside beta authority |

### Alternatives Considered

- **Eden Treaty as the only public contract:** rejected because non-TypeScript consumers and external connector ecosystems still need a stable language-neutral contract. Eden is the preferred first-party TypeScript interface; checked-in OpenAPI remains a compatibility and generation boundary.
- **Separate REST, MCP, and collaboration microservices immediately:** rejected because deployment separation would add network boundaries and operational overhead before independent scaling or ownership needs exist. Internal modules and Cloudflare bindings preserve a later split.
- **D1 as the primary document store:** rejected because live collaboration needs per-entity strong consistency and coordination already supplied by Durable Objects. D1 remains a future global relational index when the product introduces organizations, billing, or cross-document query requirements.
- **Persist a full Markdown file on every edit:** rejected as a second mutable authority and unnecessary write amplification. Version-consistent Markdown projections and optional cached snapshots preserve portability.

### Risks and Mitigations

- **Merge correctness risk:** `recreateTransform` skips steps that cannot map across directly overlapping concurrent edits. Maintain adversarial and property-based coverage, surface conflicts when intent cannot be preserved, and never describe skipped overlapping intent as lossless convergence.
- **Authentication risk:** custom keys and a shared administration secret are acceptable only for a tightly controlled private beta. Remove committed secret values, add audit events and revocation, rate-limit sensitive routes, and keep OAuth as a deliberate next-stage decision.
- **Browser security risk:** collaborative Markdown is untrusted active input. Keep credentials out of JavaScript, enforce same-origin session controls, sanitize rendering separately from storage, restrict CSP/network destinations, and test malicious content on initial and realtime renders.
- **Authorization drift risk:** a flat collaborator list cannot represent owner actions, and a derived registry can become stale. Enforce roles only at the coordinator; reconcile discovery asynchronously and test partial failures and revocation propagation.
- **Realtime abuse risk:** long-lived streams can outlive authorization or accumulate unbounded events. Bind streams to identity/session versions, cap connections and queues, expire/revalidate them, and force resync or closure for slow consumers.
- **Contract drift risk:** REST and MCP can diverge despite shared domain code. Contract tests must execute equivalent operations through both transports and compare authorization, validation, errors, and versions.
- **Whole-document consistency risk:** assembling many independently versioned sections can observe mixed revisions. The coordinator must issue or capture a document projection revision and define how section changes invalidate or advance it.
- **UI scope risk:** building a general editor could consume the beta. Limit the first-party client to the engineering-planning golden path and treat advanced workspace features as deferred.
- **Operational risk:** no Worker currently exists in either available Cloudflare account. Staging creation needs an explicit account choice and real secret provisioning; planning does not authorize deployment by itself.

### Phased Delivery

1. **Trust the backend:** restore green quality gates, add measured coverage and CI, harden secrets/config, and document known convergence limits.
2. **Establish correctness contracts:** settle fidelity, conflicts, roles, revisions, lifecycle, realtime recovery, and resource budgets before publishing external schemas.
3. **Establish the platform contract:** introduce shared application operations, REST/OpenAPI, explicit capability parity, and generated SDK access.
4. **Prove participation:** add a focused web client that exercises the public contract; keep CLI work independently gated.
5. **Operate a private beta:** configure staging, run remote MCP/web smoke tests, instrument activation and reconciliation signals, and recruit design partners.

### Assumptions

- `confirm:auto` applies to this autonomous planning run; inferred implementation bets are recorded here rather than held for another confirmation.
- The existing default branch can be normalized separately; branch renaming is not required to implement beta behavior.
- A private beta may use operator-minted participant credentials while the team evaluates human identity requirements.
- Attachments are not needed for the first engineering-planning golden path.
- The web compatibility spike may reject Milkdown without changing the Product Contract; another ProseMirror/Yjs-capable editor may replace it.
- Owner/editor/viewer is the smallest role model that realizes the already-confirmed lead ownership and review workflow; richer organization roles remain out of scope.
- Realtime beta editing uses versioned application operations plus notifications rather than exposing a raw client-owned Yjs sync protocol.

### Deferred Implementation Notes

- Choose a maintained OpenAPI schema/generation utility during U3 after verifying workerd and build-time compatibility; the contract shape is fixed, not the generator package.
- Choose the web build adapter and hosting layout during U6's compatibility spike based on current TanStack Start and Cloudflare guidance.
- Set coverage and latency thresholds after capturing the current baseline in U1; thresholds must then be committed and enforced rather than left aspirational.

---

## Implementation Units

**Execution order:** U1 → U2 → U5 → U3 → U4 → U6 → U9 → U10 → U7 → U8. U-IDs remain stable even though correctness contract work (U5) moves ahead of public contract publication.

### U1. Restore a trustworthy quality baseline

- **Goal:** Make the existing backend's quality signal green, measurable, and enforceable before feature expansion.
- **Requirements:** R1-R9, R19; KTD1.
- **Files:** `src/mcp/server.ts`, `vitest.config.ts`, `package.json`, `bun.lock`, `.github/workflows/ci.yml`, `README.md`, tests under `test/` as needed.
- **Approach:** Fix the current timer typing error without weakening types; add the Vitest V8 coverage provider and explicit include/exclude rules; capture the baseline; commit justified thresholds for branches, functions, lines, and statements; add GitHub CI using the repository's Bun quality command. Suppress dependency sourcemap noise only when it cannot hide project failures, and make expected rejection tests fail cleanly rather than emit misleading uncaught exceptions.
- **Test scenarios:**
  - The full `check` script passes from a clean install on the supported Bun version.
  - Coverage includes all runtime files under `src/` except ambient type declarations and reports a numeric baseline.
  - Lowering exercised behavior below a committed threshold fails the coverage gate.
  - Expected authorization, not-found, and stale-version rejections remain asserted without being reported as unrelated uncaught worker exceptions.
  - CI runs typecheck, lint, tests, and coverage for pull requests and the default branch.
- **Verification:** Local quality and coverage commands pass; the workflow syntax is valid and uses a pinned Bun setup action/version policy.

### U2. Harden beta configuration and credential administration

- **Goal:** Make local, staging, and production configuration explicit and prevent development credentials from reaching a deployment.
- **Requirements:** R5, R17-R20; KTD7, KTD9-KTD12, KTD16.
- **Files:** `wrangler.jsonc`, `src/index.ts`, `src/types.ts`, generated Worker environment types, `src/durable-objects/registry-do.ts`, `test/mcp/auth.test.ts`, new administration/security tests, `.dev.vars.example`, `README.md`.
- **Approach:** Remove the committed admin-secret value; declare required secrets; define non-sensitive environments and observability settings; replace handwritten binding types with Wrangler-generated types where compatible. Move mint/rotate/revoke operations behind an environment-scoped operator plane that is unreachable with ordinary client credentials, never silently overwrites a live key, and records redacted actor/reason/result audit events. Add short-lived browser session exchange, invite expiry/replay protection, same-origin cookies, CSRF/CORS policy, logout, and revocation. Establish request/content/section/document/socket/diff/projection budgets and staging kill switches before external API publication. Keep the Cloudflare account ID out of committed config until the operator selects the intended account.
- **Test scenarios:**
  - Startup/deploy validation reports a missing required admin secret rather than falling back to a development value.
  - Minted keys are returned once, stored only as salted hashes, validate successfully, and stop validating after revocation.
  - Duplicate mint does not replace a live credential; explicit rotation invalidates only the intended credential and records an audit event without key material.
  - Browser code cannot read the session credential; unapproved origins and cross-site state-changing requests fail; expiry, logout, or revocation stops new requests.
  - Invalid agent IDs, oversized requests, repeated invalid secrets, and unknown keys receive stable safe errors without secret or document content leakage.
  - Oversized documents/updates, excessive sections, expensive projections/diffs, and connection exhaustion fail before content mutation with stable retry semantics.
  - Staging and production configurations bind the same required Durable Object classes and isolate their Worker names/state.
- **Verification:** Config validation, generated types, auth tests, and a local Wrangler smoke run pass without real secrets entering logs or git.

### U3. Introduce shared contracts and transport-neutral application operations

- **Goal:** Create one typed application boundary that both MCP and HTTP can use without moving live authority out of Durable Objects.
- **Requirements:** R5, R12, R13, R16; KTD2-KTD4, KTD10-KTD15.
- **Files:** new `src/contracts/`, new `src/application/`, refactors in `src/mcp/tools/`, `src/mcp/server.ts`, `src/types.ts`, new contract/application tests.
- **Approach:** Define stable input/output schemas, caller identity/session context, role capabilities, public error categories, and document use cases around the existing coordinator. Make coordinator membership authoritative and registry discovery a derived projection updated through idempotent operations and repairable reconciliation. Define the operation-by-surface capability matrix and refactor MCP handlers to use the application layer. Preserve typed domain errors while collapsing unauthorized and nonexistent protected-resource responses externally to prevent enumeration.
- **Test scenarios:**
  - Every existing MCP document, section, coordination, and change-awareness operation passes through the application layer with unchanged behavior.
  - Validation rejects malformed IDs, missing versions, and unsupported values before reaching a content Durable Object.
  - Application errors preserve not-found, forbidden, stale-version, conflict, and internal categories without leaking document content.
  - Equivalent caller context produces the same authorization outcome regardless of adapter.
  - Owners, editors, and viewers receive exactly their capability matrix; last-owner removal fails and ownership transfer is explicit.
  - Failure between coordinator mutation and registry projection is repaired deterministically; replayed create/invite/remove operations are idempotent and registry state never grants access.
  - Collaborator removal takes effect at the coordinator immediately even when discovery cleanup is delayed.
- **Verification:** Existing MCP suites remain green; new application contract tests cover every public operation and error category.

### U4. Add the versioned REST/OpenAPI surface and Markdown projections

- **Goal:** Expose document collaboration and portable Markdown through a stable public HTTP contract.
- **Requirements:** R6-R13, R16, R20; F1-F4; AE3-AE6; KTD2-KTD6, KTD10-KTD15.
- **Files:** new `src/http/`, new OpenAPI artifact or generator under `src/contracts/`, `src/index.ts`, coordinator/registry extensions, new `test/http/`, Markdown projection tests.
- **Approach:** After U5 fixes correctness result types, add a versioned REST namespace covering document discovery, metadata, ordered sections, section reads/updates, role administration, claims, awareness, diffs, lifecycle, current Markdown, and approved Markdown. Use shared operations. Add coordinator-owned monotonic revisions and ordered section-version manifests so a projection is reproducible; compaction must retain or explicitly expire referenced versions. Mark-ready records owner/time/revision, later mutation reopens the draft, and publication retrieves the approved revision. Publish OpenAPI plus a versioned realtime protocol covering ordered cursors, replay, gaps, resync, bounded queues, authorization expiry, and revocation closure.
- **Test scenarios:**
  - An authenticated client completes create, invite, section, claim, read, update, release, ready-state, and full-Markdown flows through HTTP only.
  - REST and MCP return equivalent success, authorization, validation, stale-version, and not-found semantics for shared operations.
  - A whole-document Markdown read follows coordinator section order, includes each section exactly once, and carries the projection revision it represents.
  - A section change invalidates the prior document projection; a concurrent assembly either returns a consistent captured revision or retries, never an undocumented mixed state.
  - Mark-ready and concurrent mutation serialize deterministically; approved Markdown remains retrievable by its revision after the live draft reopens.
  - Removed collaborators and revoked credentials lose active streams within the committed bound; slow consumers follow a bounded resync/close path and reconnect fully reauthenticates.
  - Protected nonexistent and unauthorized IDs share the same public response class while redacted internal audit retains the distinction.
  - OpenAPI validation covers all success and error responses and excludes administration secrets.
- **Verification:** HTTP integration and contract-parity suites pass in the Workers runtime; the checked-in/generated OpenAPI artifact has no uncommitted drift.

### U5. Strengthen fidelity, conflict, and recovery evidence

- **Goal:** Turn the portability and convergence promises into explicit, measurable compatibility behavior.
- **Requirements:** R1-R10, R20; F2-F4; AE1-AE5; KTD5, KTD6, KTD14, KTD16.
- **Files:** `src/crdt/markdown-schema.ts`, `src/crdt/recreate-transform.ts`, `src/crdt/section-doc.ts`, section/coordinator code, `test/crdt/`, `test/durable-objects/`, `test/load/`, new Markdown compatibility fixtures and documentation.
- **Approach:** Execute after U2 and before external API schemas are frozen. Define the supported Markdown matrix, canonicalization, conflict, stale-recovery, revision-retention, and browser-safe rendering outcomes; add fixture-based semantic round trips and adversarial overlapping edits. Expose irreconcilable intent as a typed conflict/recovery result rather than silently skipping an unmappable step. Preserve hostile raw constructs in canonical export while sanitizing preview/render projections. Retain a later performance pass for cold, cross-section, and hot-section thresholds established from U1's baseline.
- **Test scenarios:**
  - Supported headings, lists, task lists, tables, code, links, images, blockquotes, frontmatter, HTML, and custom containers follow the documented preservation rule.
  - Non-overlapping concurrent edits converge with all intent preserved.
  - Directly overlapping structural edits either merge according to a documented deterministic rule or return explicit conflict/recovery information; no step disappears silently.
  - Offline updates inside retention merge; updates outside retention return the documented re-read recovery path without mutation.
  - Scale and compaction tests enforce committed thresholds and retain schema-valid Markdown.
  - Script/event-handler payloads, unsafe URL schemes, SVG/HTML attacks, malicious links, and remote-image privacy cases remain inert in browser projections without being silently deleted from canonical export.
- **Verification:** Compatibility fixtures, property/adversarial suites, runtime integration tests, and load thresholds pass.

### U6. Deliver the generated SDK and remote agent proof

- **Goal:** Prove that typed clients and a real remote MCP agent can complete the golden path over published contracts.
- **Requirements:** R11-R13, R16, R20; F1-F4; AE5, AE6; KTD2, KTD3, KTD13, KTD15.
- **Files:** new `packages/sdk/`, root workspace/build configuration, remote MCP evaluation tests, onboarding documentation.
- **Approach:** Generate or validate the TypeScript client from OpenAPI and enforce drift checks. Drive a black-box remote MCP evaluation through actual discovery and authentication, not direct handler calls. The agent must discover accessible documents, inspect structure with bounded context, understand permissions/claims/presence, update from a base version, recover from stale/conflict/reconnect states, observe lifecycle changes, and retrieve the approved Markdown without hidden operator or REST steps.
- **Test scenarios:**
  - SDK operations conform to the checked-in capability matrix and OpenAPI success/error schemas.
  - An unfamiliar remote MCP client completes the required agent golden path using tool discovery and machine-actionable recovery fields.
  - Agent responses disclose only requested section context and attribute every mutation to the authenticated principal.
  - Expired/revoked credentials, forbidden documents, stale/conflict states, disconnection, cursor gaps, and reconnect produce actionable bounded recovery.
- **Verification:** SDK drift checks and black-box remote MCP protocol evaluations pass against the Workers runtime and staging in U7.

### U9. Deliver the focused human editor

- **Goal:** Prove that humans and agents can participate in the same document through the public API and realtime contract.
- **Requirements:** R14-R17, R20; F1-F4; AE5, AE6; KTD8, KTD11-KTD16.
- **Files:** new `apps/web/`, root workspace/build configuration, web unit and browser end-to-end tests, human onboarding documentation.
- **Approach:** Run a Milkdown/TanStack Start/Cloudflare compatibility spike, then build only the golden-path experience: exchange an invite for a short-lived session, create/open a document, navigate sections, edit through versioned operations, observe presence/claims/events, review safe rendered content and canonical Markdown, administer roles as owner, mark a revision ready, and retrieve the approved snapshot. The web client uses only the generated SDK and public realtime path; CLI work is deferred unless beta onboarding proves it necessary.
- **Execution note:** Prove editor/runtime compatibility, hostile-content safety, and remote update flow before visual polish.
- **Test scenarios:**
  - A web user exchanges a valid invite, cannot read the session credential from JavaScript, and loses access after logout/expiry/revocation.
  - A user sees section order, edits content, observes an MCP participant without refresh, and inspects the same revision returned by the API.
  - Role-gated controls and server enforcement match for owner, editor, and viewer; destructive or ready-state actions require owner authority.
  - Hostile stored Markdown stays inert on initial and realtime render under the committed CSP and URL/image policy.
  - The production bundle imports no server or Durable Object implementation modules and passes accessibility smoke checks.
- **Verification:** Compatibility spike evidence, production build, unit tests, browser collaboration/auth/security tests, and accessibility smoke checks pass.

### U10. Establish tenant-aware human and agent identity

- **Goal:** Add multi-tenant human authentication without weakening document isolation or conflating organization roles with collaboration roles.
- **Requirements:** R5, R13, R17-R24; AE3, AE6-AE8; KTD2, KTD7, KTD10-KTD13, KTD17.
- **Files:** new `src/auth/`, Better Auth schema and D1 migrations, `src/contracts/`, application/coordinator/registry/session/realtime auth paths, `wrangler.jsonc`, `apps/web/`, OpenAPI/Eden/SDK contracts, tenant security tests and migration fixtures.
- **Approach:** First add an immutable tenant ID to caller context, document authority, registry projections, agent credentials, browser sessions, deterministic routing, and audit events, with an idempotent legacy-tenant migration. Require tenant equality before document collaborator checks and retain non-disclosing errors. Then configure Better Auth core plus the organization plugin on D1, expose same-origin auth endpoints, and map verified user+organization sessions into tenant-aware caller context. Organization owner/admin/member permissions govern tenant administration and agent credential lifecycle; coordinator owner/editor/viewer roles continue to govern individual documents. Do not enable teams, dynamic organization roles, SSO, billing, or Better Auth API-key session impersonation for the beta.
- **Test scenarios:**
  - Identical external subject labels in two tenants remain distinct principals and cannot enumerate, read, subscribe to, or mutate each other's resources.
  - Deterministic create replay is idempotent inside a tenant and produces a different document ID in a different tenant.
  - Legacy registry/coordinator/session/credential state migrates exactly once to the reserved legacy tenant without changing content, versions, hashes, or access for existing credentials.
  - Better Auth sign-in, sign-out, organization creation, invitation acceptance, active-organization changes, membership removal, and session expiry produce the expected tenant caller context.
  - Organization membership alone grants no document content access; a document collaborator removed from one document retains only their other explicitly granted documents.
  - Tenant owners/admins can manage tenant-owned agent credentials; ordinary members cannot. Credential rotation/revocation closes the correct tenant's active streams without affecting an identical agent label in another tenant.
  - Missing, forged, stale, cross-origin, or cross-tenant human sessions fail before resource routing and validation with stable non-disclosing errors.
- **Verification:** Tenant adversarial and migration suites, Better Auth organization/session integration tests, REST/MCP/Eden parity tests, generated-contract drift checks, web auth tests, Workers runtime tests, and a local D1 migration smoke all pass before U7 deployment.

### U7. Establish staging deployment and beta observability

- **Goal:** Operate the complete golden path safely in a selected Cloudflare staging account before production exists.
- **Requirements:** R17-R20; AE7; KTD9-KTD16.
- **Files:** `wrangler.jsonc`, deployment/CI workflow files, structured logging and metrics modules, smoke-test configuration, runbooks under `docs/`.
- **Approach:** Select and record the target account outside committed secrets; provision required staging secrets and Durable Object migrations; deploy API/MCP and web clients through repeatable CI; add structured request IDs, auth/admin/membership/lifecycle audit events, error categories, latency measures, activation events, and reconciliation lifecycle events without logging document content. Add canary allowlists, partner quotas, abuse dashboards, emergency write/realtime/minting kill switches, remote smoke tests, and rollback instructions.
- **Test scenarios:**
  - A staging deployment from a clean checkout applies migrations and refuses to start when required secrets are missing.
  - Remote health, MCP discovery, authenticated document lifecycle, web participation, and complete Markdown smoke tests pass.
  - Logs correlate a request across adapter, coordinator, and section operations without exposing keys or document content.
  - Staging rehearses session/key revocation propagation, role removal, stream closure, CSP/CORS/CSRF controls, quotas, and each emergency kill switch.
  - A failed rollout can return to the previous Worker version without losing persisted document state.
- **Verification:** Staging deployment records, remote smoke output, observability queries, and rollback rehearsal satisfy the runbook.

### U8. Run the design-partner beta proof

- **Goal:** Validate that Amethyst reduces fragmented engineering-planning handoffs rather than merely demonstrating collaboration technology.
- **Requirements:** R17-R20 and all Success Criteria; F1-F4.
- **Files:** product telemetry definitions, beta runbook and interview guide under `docs/`, golden-path fixtures, issue templates or feedback capture configuration.
- **Approach:** Run at least one realistic PRD/architecture/level-of-effort exercise with an engineering lead, multiple contributors, a repository-aware MCP agent, and the web client. Capture activation, consolidation success, reconciliation effort, completion, failure/recovery events, and repeat intent. Convert product failures into prioritized follow-up plans rather than expanding this implementation unit opportunistically.
- **Test scenarios:**
  - A participant unfamiliar with the codebase follows the onboarding path without operator intervention beyond credential/invite issuance.
  - Contributions arrive through at least two distinct surfaces and produce one review-ready Markdown artifact.
  - The exercise records time spent reconciling after the final contribution and identifies any remaining manual artifact handoffs.
  - A deliberately stale edit and a temporary disconnect are recovered without silent loss.
- **Verification:** A completed beta evidence report links telemetry, observed failures, qualitative feedback, and the decision to proceed, revise, or narrow the beta.

---

## Verification Contract

| Gate | Applies to | Done signal |
|---|---|---|
| Type safety and formatting | U1-U7 | Typecheck and Biome checks pass from a clean install. |
| Worker-runtime unit and integration tests | U1-U7 | All Vitest Workers-pool suites pass without misleading unhandled errors. |
| Coverage | U1-U5 | V8 coverage meets committed thresholds for all included runtime modules. |
| Contract parity | U3-U6 | Equivalent MCP and REST operations satisfy shared success/error scenarios. |
| Role and revocation security | U2-U9 | Owner/editor/viewer, credential/session removal, and long-lived stream closure satisfy the capability matrix. |
| Markdown fidelity and convergence | U4-U6 | Compatibility, adversarial merge, stale/offline, compaction, and scale suites pass. |
| Browser trust boundary | U5, U9 | Session secrecy, CSRF/CORS, sanitized rendering, CSP, URL/image policy, and hostile realtime updates pass. |
| Client builds and browser behavior | U6, U9 | SDK and web production builds plus browser collaboration tests pass. |
| Deployment safety | U2, U7 | Required-secret validation, staging smoke, observability, and rollback rehearsal pass. |
| Product proof | U8 | A real multi-participant planning exercise produces review-ready Markdown and measured reconciliation evidence. |

---

## Definition of Done

- The Product Contract remains satisfied without introducing a destination knowledge silo or bidirectional sync dependency.
- All U1-U8 test scenarios and applicable Verification Contract gates have evidence.
- MCP, REST, the generated SDK, and the first-party web client operate through shared application contracts and consistent authorization/version semantics; a CLI remains possible but does not block beta.
- Concurrent, stale, offline, and directly overlapping edits have documented, tested outcomes with no silent content loss.
- Complete versioned Markdown is available without manually collecting intermediate artifacts.
- Staging is repeatably deployed in the selected Cloudflare account with required secrets, observability, remote smoke tests, and rollback instructions.
- The engineering-planning golden path is documented and has been exercised with beta participants through at least two distinct contribution surfaces.
- Deferred connector, destination-sync, rich workspace, and OpenMemory work remains outside the beta implementation.
