---
title: AgentDoc Backend - Plan
type: feat
date: 2026-07-18
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
execution: code
product_contract_source: ce-plan-bootstrap
---

# AgentDoc Backend - Plan

## Goal Capsule

- Objective: ship a working Cloudflare Workers + Durable Objects backend, fronted by an MCP server, that implements AgentDoc's document/section/coordination/change-awareness tool surface and satisfies all five PRD success criteria.
- Authority hierarchy: the Product Contract below (derived from the user's PRD) is the source of product intent; the Key Technical Decisions in the Planning Contract govern architecture; implementer judgment applies only to the items listed in Open Questions.
- Stop conditions: pause and surface a blocker if implementation discovers a KTD is structurally wrong (for example, `prosemirror-model`/`y-prosemirror` proving unable to run correctly in the Workers runtime, per U2's first spike) rather than silently working around it.
- Execution profile: U1 is scaffolding-first; U2 onward is test-scenario-driven, since CRDT merge correctness is the load-bearing property of the whole system and needs proof, not just implementation.
- Tail ownership: the implementer sequences U1 through U8 in dependency order and follows standard feature-branch conventions established in U1; there is no special rollout/phasing beyond unit order.

---

## Product Contract

### Summary

AgentDoc is a cloud-hosted, CRDT-backed collaborative markdown backend where AI agents, not humans, are the primary participants. A document is an ordered list of independently addressable sections; agents read, write, claim, and observe sections through MCP tools without ever touching CRDT internals, and concurrent edits converge without data loss or server-side tie-breaking.

### Problem Frame

Agents that need to collaborate on a shared document currently have no good primitive: sequential hand-off files block parallelism, independent-copy-then-merge is lossy, and human-oriented tools (Notion/Google Docs via MCP) are rich-text-first and context-window-hostile at high agent concurrency. The underlying primitives — CRDTs, cloud sync engines, MCP — exist separately but nothing assembles them for agents as first-class participants.

### Prior Art Check

Research during planning found no existing project combining agent-first design, an MCP interface, section-scoped CRDT sync, and advisory (non-locking) claims:

- **Yjs subdocuments** (and Liveblocks 1.6's productized support for them) is the closest match for the section-scoping mechanism — lazy-loaded, independently syncable sub-CRDTs nested under a parent doc — but it is human-first, rich-text-oriented tooling with no MCP interface and no claim/coordination layer.
- **CodeCRDT** (arXiv 2510.18893) and Electric SQL's "AI agents as CRDT peers with Yjs" article describe agents editing a shared Yjs doc, but both use a single monolithic doc (no sectioning) and no MCP transport.
- **CHAP** (github.com/BrightbeamAI/chap) explicitly identifies that MCP and A2A lack a shared-workspace primitive for human-agent collaboration, but solves a different problem — an audit/task-lifecycle protocol, not real-time text CRDT merge.
- Existing Notion/Google Docs MCP servers expose whole-page or whole-range writes; neither has a safe, independent per-section sync unit.

Verdict: the individual building blocks exist, but this specific combination is not shipped anywhere found. This is genuinely open, not a duplicated effort.

### Requirements

**Data model and format**

- R1. Document content is stored and exchanged as markdown strings; any transformation to/from a rich-text node tree is a frontend concern outside this system.
- R2. A document is an ordered list of independently addressable, independently syncable sections; agents operate on sections, not on a whole-document blob.

**Concurrency and convergence**

- R3. Concurrent edits to the same section from multiple agents converge deterministically with no data loss and no server-side tie-break.
- R4. An agent that disconnects can keep generating edits locally and have them merge automatically on reconnect, including after at least 5 minutes offline.

**Scoped access**

- R5. Reading a section returns only that section's content; sibling sections are never included in the response.
- R6. Listing a document's sections returns IDs and titles only, never full content.

**Coordination**

- R7. Agents can claim a section (advisory) and release it; claims are visible to all participants but never block a concurrent write to that section from another agent.
- R8. The system exposes the current claim state of all sections in a document on request.
- R9. The system exposes document-wide presence/awareness — which agents are connected and what they're doing — appearing within 1s of connect and reflecting disconnects within 10s.

**Change awareness**

- R10. Agents can subscribe to changes on a document or section and receive near-real-time notifications.
- R11. Agents can fetch a diff of what changed in a section since a given version, expressed in markdown terms an agent can read directly.

**Interface**

- R12. All document, section, coordination, and change-awareness operations are exposed as MCP tools; agents never need to understand CRDT internals, WebSocket protocols, or sync state.

**Durability and scale**

- R13. Documents persist durably server-side; no running agent or client is required to keep a document alive, and it survives all participants disconnecting for days to weeks.
- R14. The system supports 50 concurrent agents and 100 sections per document (~10k words/section) without individual-agent latency degradation, and editing one section never requires loading the full document's CRDT state.

**Access and identity**

- R15. Listing documents returns only documents where the calling agent is an explicit collaborator; document metadata includes an explicit collaborator list, and every document- or section-scoped tool call is rejected for a non-collaborator agent.

### Scope Boundaries

- No human-facing editor UI ships in this plan, and no WebSocket/live-sync endpoint code ships either — the per-section `Y.Doc` built for the MCP path is structurally reusable by a future editor-facing WebSocket endpoint without a rewrite, but that endpoint itself is Deferred to Follow-Up Work below, not a stub in this plan's units.
- No vector database, RAG, or semantic-similarity retrieval.
- No workflow orchestration — this system never decides which agent works on which section.
- No chat/messaging layer — claims and awareness are document-state signals, not agent-to-agent messages.

**Deferred to Follow-Up Work**

- The live y-protocol WebSocket path for a human-facing editor — no code or test surface in this plan, per the Scope Boundaries change above.
- OAuth/human-identity auth; v1 uses a minimal API-key-per-agent model (see KTD9).
- Loro as a performance optimization once the Yjs path is proven (see KTD1, OQ4).
- A hosted Yjs sync-engine-only service (y-sweet, PartyKit) as an alternative to the from-scratch Durable Object persistence layer, if U3/U8 show it's materially harder to harden than expected (see KTD1, Risks & Dependencies).

### Success Criteria

1. Two agents editing the same section simultaneously both have their changes present in the final document, with no data loss.
2. An agent reading section 3 of a 50-section document receives only section 3's content.
3. An agent offline for 5 minutes can make local edits, reconnect, and have them merge into the live document without manual intervention.
4. 50 agents connected to the same document do not cause observable edit-latency degradation for any individual agent.
5. The MCP tool surface lets an agent discover a document, understand its structure, claim a section, read it, edit it, and release it, with no out-of-band coordination.

---

## Planning Contract

### Key Technical Decisions

- **KTD1 — Document model: ProseMirror's `Node`/`Fragment`/`Schema` (via `prosemirror-model`), synced through `y-prosemirror`'s existing Yjs binding (`Y.XmlFragment`) — not a hand-rolled mdast-to-Yjs mapping, not block-level text chunking, not a single flat `Y.Text`.** No library exists for mapping a markdown AST (mdast) directly to Yjs shared types (confirmed: no `y-mdast`/`yjs-mdast`/`remark-yjs` package anywhere), so a raw-mdast approach would mean hand-building both the tree-to-Yjs mapping and the structural merge logic from scratch. ProseMirror avoids this: its document model is confirmed environment-agnostic (`prosemirror-model`'s only runtime dependency is `orderedmap`; no DOM requirement in its core `Node`/`Fragment`/`Schema` classes), and `y-prosemirror` exports standalone conversion functions (`prosemirrorJSONToYDoc`, `yDocToProsemirrorJSON`, `prosemirrorToYXmlFragment`, and the reverse) that operate on a plain `Y.Doc`/`Y.XmlFragment` and a ProseMirror document with no live `EditorView` required — the same headless pattern Hocuspocus uses for its server-side hooks. Choosing ProseMirror's schema means AgentDoc reuses `y-prosemirror`'s already-hardened, production-proven structural CRDT merge logic (used by Tiptap, BlockNote, and every serious Yjs-backed editor) instead of inventing an equivalent from zero. `prosemirror-markdown` (built on `markdown-it`) parses agent-submitted markdown into a ProseMirror doc and serializes the live doc back to markdown at the two boundaries (agent write-in, agent read-out) — the schema is constrained to what markdown can express, so no rich-text/embed/database universe leaks through R1's "markdown is canonical" boundary the way it would in a Notion-style arbitrary block schema. A second, deliberate payoff: because the stored representation is the same one Milkdown, Tiptap, or any other `y-prosemirror`-based editor already expects, a future human-facing frontend can connect directly via a standard y-websocket endpoint with zero backend rework — AgentDoc becomes a usable backend for that whole editor ecosystem, not a bespoke agent-only format. Automerge has no equivalent partial-loading concept and documents a scaling penalty for granular multi-document modeling (its own PushPin project); Loro has strong performance claims but no evidenced Cloudflare Workers/WASM ecosystem story.
  - Serialization is canonical/opinionated (Prettier-for-markdown style), not byte-preserving: list marker style, emphasis style, and blank-line spacing normalize to one consistent form on every read. This is treated as a feature, not a defect — with many agents each having their own formatting habits, canonical output means `get_diff_since` (R11) surfaces real content changes rather than incidental style noise from whichever agent wrote last.
  - Content `prosemirror-markdown`'s schema doesn't model (YAML frontmatter, math, custom containers, any raw HTML the schema can't represent) is preserved as a verbatim opaque pass-through node rather than dropped or mangled — this is what makes importing an arbitrary existing `.md` file safe: unsupported constructs round-trip exactly as-authored (merging only coarsely if two agents concurrently touch that same opaque block, an acceptable rare edge case), never silently corrupted or lost. `prosemirror-view` must be an installed (but never instantiated) dependency of `y-prosemirror` even in headless use — confirmed its module-scope browser-global access is guard-checked, so importing it should not throw in a Workers isolate, but this is unverified in workerd specifically and is called out as a risk below.
  - Alternative considered: hand-rolled mdast(`remark`)-to-raw-Yjs-primitives mapping — rejected once research confirmed no such library exists; would require building both the tree-to-Yjs mapping and the diff/merge logic from scratch, duplicating what `y-prosemirror` already solves.
  - Alternative considered: block-level markdown-text chunking (split a section into flat top-level blocks, `Y.Text` per block) — rejected: still leaves nested structure (lists within lists, table cells) vulnerable to flat-text garbling, and still requires hand-building the array-diff/merge logic `y-prosemirror` already provides for a real node tree.
  - Alternative considered: a single flat `Y.Text` per section (the original version of this decision) — rejected for the reasons above (structural garbling, per-write diff cost scaling with whole-section size).
  - Alternative considered: Milkdown itself, run server-side — rejected: Milkdown's `Editor` requires a DOM root and instantiates a live `EditorView` throughout; it is not headless-capable. Its underlying pieces (`prosemirror-model`, `prosemirror-markdown`, `y-prosemirror`) are used directly instead.
  - Alternative considered: Automerge-repo — rejected, no partial-loading primitive and a documented scaling penalty for many-small-documents modeling that this plan's per-section-DO shape would otherwise invite.
  - Alternative considered: Loro — deferred to OQ4 as a later optimization once Yjs is proven; no Workers integration evidence today.
  - Alternative considered: a hosted Yjs sync-engine-only service (e.g. y-sweet, PartyKit's Yjs hosting) instead of building persistence/compaction on Durable Objects directly — rejected for v1: it would add an external hosted dependency outside Cloudflare's infrastructure while still requiring this plan's coordinator, claims, presence, and MCP layers to be built regardless, so it replaces only KTD6's persistence piece at the cost of a second operated service. Durable Objects already supply the per-section isolation and durability primitive this plan needs.

- **KTD2 — One Durable Object per section, plus one coordinator Durable Object per document.** This is the routing-level enforcement of R5/R14: an agent touching section 7 structurally cannot load sections 1-99's state, and no single object's request throughput absorbs all 50 agents' traffic. A single per-document DO holding everything was rejected because isolation would depend on client discipline rather than being structural.

- **KTD3 — `update_section` is a discrete, base-versioned diff-and-merge write computed at the ProseMirror-document level: the agent's incoming markdown is parsed into a fresh ProseMirror doc and diffed against a reconstruction of the section's ProseMirror doc as of the agent's own `baseVersion`, never against the section's live current state.** The MCP tool surface is request/response (an agent calls `update_section(markdown, baseVersion)`; it does not maintain a persistent Yjs replica). `read_section` and every `update_section` response return the section's markdown (serialized via `prosemirror-markdown` from the live doc per KTD1) alongside an opaque `baseVersion` token (a Yjs state vector) the agent echoes back on its next write — the agent treats it as an opaque cursor, never inspecting or constructing it, preserving R12. On `update_section`, the SectionDO: (1) reconstructs the ProseMirror doc as it existed at `baseVersion` (via `y-prosemirror`'s `yDocToProsemirrorJSON` applied to a Yjs snapshot read at that version, not the live doc); (2) parses the agent's incoming markdown into a fresh, plain ProseMirror doc via `prosemirror-markdown`; (3) computes a `Transform` describing the minimal insert/delete/replace `Step`s from the base doc to the new doc (a hand-built "recreate transform" function — no maintained library does this; `prosemirror-recreate-transform` and `prosemirror-diff` are both abandoned/low-quality but usable as reference material); (4) applies that `Transform`'s `Step`s to the *live* Yjs-bound ProseMirror doc, which `y-prosemirror`'s sync machinery (the same logic its `ySyncPlugin` uses for a live editor) translates into proper Yjs operations on the underlying `Y.XmlFragment`. Yjs's CRDT algorithm resolves operations by content identity and causal history, not positional index, so operations anchored to an older base still merge correctly into a doc that has since been mutated by other agents' transactions — and because most concurrent edits land on different parts of the document tree, most merges never even reach a shared node.
  - Diffing against the section's live current state instead of the agent's own base (an earlier, rejected version of this decision) silently discards concurrent edits: if agent A's insertion has already landed by the time agent B's diff is computed, and that diff is taken against the now-current doc, the diff sees A's insertion as present-in-current-but-absent-from-B's-submission and emits a delete op for it — destroying A's edit even though B never intended to remove it. Anchoring against `baseVersion` instead of live current state is what prevents this; it is the load-bearing correctness property of the whole convergence guarantee (R3, R4).
  - Correctness note: Yjs's convergence guarantee (no data loss) holds regardless of how well the Transform-recreation heuristic matches a human's intuition about "what changed" — CRDT merge is provably convergent for any well-formed operation sequence. What the diff heuristic affects is whether a merge's *shape* is elegant (recognizing a moved paragraph vs. treating it as delete+insert), a quality concern, not a correctness one. The property that actually matters — no data loss, structurally valid result — is proven via property-based/fuzz tests in U2 (many randomly generated concurrent-edit pairs, asserting nothing is ever lost and the result is a schema-valid ProseMirror doc), not just hand-picked examples, since the matching problem itself is heuristic like any diff algorithm and cannot be proven optimal.
  - The same underlying Yjs-bound ProseMirror doc is what a future `y-prosemirror`-based frontend (Milkdown, Tiptap, or similar) would attach to directly via a standard y-websocket endpoint, so that path is additive with zero backend rework.
  - Alternative considered: last-write-wins full replace — rejected, violates R3 directly.
  - Alternative considered: version-token optimistic concurrency (reject stale writes) — rejected, PRD requires the write to always succeed and merge, not be rejected.
  - Alternative considered: an ephemeral short-lived Yjs session per `update_section` call (using the same protocol the future live-editing WebSocket path would use) instead of snapshot-based diffing — a real option since the sync primitive already exists in the design for the future frontend; deferred rather than adopted for v1 to keep the MCP-facing call a plain request/response with no session lifecycle for the implementer to manage, revisit if Transform-recreation proves too costly during U3.

- **KTD4 — Claims and document-wide presence are plain mutable state on the coordinator DO, separate from Yjs's own awareness protocol.** Claims (R7) are advisory signal, not something the CRDT layer merges conflict-free, so a simple `{sectionId -> {agentId, claimedAt}}` map with an alarm-driven staleness sweep is sufficient and keeps Yjs focused purely on content convergence. Yjs's built-in awareness protocol is reserved for the optional live-editing cursor path.

- **KTD5 — Diffs exposed to agents are markdown-level unified text diffs, never raw Yjs binary updates or ProseMirror node structures.** Yjs state vectors are used internally to know what changed since a given point, but the MCP-facing response serializes both the old and new ProseMirror-doc snapshots to markdown (via `prosemirror-markdown`, per KTD1) and diffs the resulting text, so it's directly consumable by an LLM agent (R11) with no document-model vocabulary leaking into the interface.

- **KTD6 — Persistence uses Durable Object SQLite-backed storage with periodic snapshot-and-compact.** Yjs update logs grow unboundedly over "days to weeks" of edits (R13); an alarm-triggered routine periodically encodes a full-state snapshot and truncates the prior incremental-update log once the snapshot is durably written, keeping per-section storage bounded. Needs load-test validation (U8) against the scale target. Section markdown content is never written to request/error logs, since it may carry sensitive agent-authored work; document retention/deletion policy for inactive documents is deferred to the frontend/OAuth phase alongside KTD9's broader auth model.

- **KTD7 — MCP hosted via Cloudflare's Agents SDK `McpAgent` (Streamable HTTP transport).** A documented, supported pattern; tool handlers resolve the target DO via `getByName` and call its RPC methods, keeping the MCP transport concern separate from CRDT/storage.

- **KTD8 — "Pure Bun" is scoped to tooling only, not the deploy runtime.** Cloudflare Workers run on workerd/V8 isolates, not Bun. Bun is the package manager, local dev script runner, and test runner (`bun test`); the actual deploy runtime is workerd via Wrangler, and Bun-specific APIs (`Bun.serve`, `bun:sqlite`) must never appear in code that ships to a Worker or Durable Object. This corrects the stack assumption in the user's request — worth flagging explicitly since "pure Bun" as stated would not deploy.

- **KTD9 — Minimal API-key-per-agent auth with an explicit collaborator list per document, enforced at the coordinator (assumption, not in PRD scope).** The PRD requires "list documents the caller has access to" and a "collaborator list" in metadata (R15) but does not specify an auth model. v1 assumes a minimal API-key identity per agent plus an explicit per-document collaborator list; human-identity auth (OAuth) is deferred to the future frontend phase. Keys are generated out-of-band and stored server-side as salted hashes, never plaintext; validation compares the presented key's hash on every request; revocation deletes the stored hash. Every document- and section-scoped MCP tool call (`list_sections`, `get_metadata`, `read_section`, `update_section`, `claim_section`/`release_section`, `get_diff_since`, `subscribe`) is checked against the calling agent's presence on the target document's collaborator list in the `DocumentCoordinatorDO` before the call is routed onward, including calls that proxy through to a `SectionDO` — a `SectionDO` is never reachable except via the coordinator's routing, so this is the single enforcement point. Flagged as an assumption in Open Questions.

### High-Level Technical Design

**Component topology** — the MCP Worker routes into a per-document coordinator, which enforces R15's collaborator check before routing structural operations and content proxying to per-section Durable Objects. A future frontend attaches to a SectionDO's WebSocket path through the same coordinator-enforced check, not around it (see Scope Boundaries — no code for this path ships in this plan).

```mermaid
flowchart TB
  AgentA[Agent A - MCP client] --> MCP[MCP Worker - McpAgent]
  AgentB[Agent B - MCP client] --> MCP
  MCP -->|RPC getByName docId, checks collaborator list| Coord[DocumentCoordinatorDO]
  Coord -->|routes create/delete/list, claims, presence| SectionDO[SectionDO, one per section]
  Coord -->|proxies read/update/diff, only after collaborator check| SectionDO
  SectionDO -->|snapshot + update log| SecStore[(DO SQLite storage)]
  Coord -->|index, claims, presence, collaborator list| CoordStore[(DO SQLite storage)]
```

**Convergence sequence (KTD3)** — two agents calling `update_section` concurrently both land, because each write diffs against the base version the calling agent actually read, not against the section's live current state, so Yjs can merge both transactions without either overwriting the other.

```mermaid
sequenceDiagram
  participant A as Agent A
  participant B as Agent B
  participant S as SectionDO (Y.Doc)
  A->>S: read_section()
  S-->>A: markdown@v0, baseVersion=v0
  B->>S: read_section()
  S-->>B: markdown@v0, baseVersion=v0
  A->>S: update_section(markdown_A, baseVersion=v0)
  S->>S: diff(snapshot(v0), markdown_A) -> ops_A; apply to live doc -> v1
  S-->>A: merged markdown@v1, baseVersion=v1
  B->>S: update_section(markdown_B, baseVersion=v0)
  S->>S: diff(snapshot(v0), markdown_B) -> ops_B; apply to live doc (already at v1) -> v2, Yjs merges ops_B against A's v1 content
  S-->>B: merged markdown@v2, includes both A's and B's edits
```

**Presence lifecycle (KTD4)** — the coordinator's disconnect detection is alarm-driven, not connection-event-driven, so it holds the <10s bound regardless of how a disconnect happened.

```mermaid
stateDiagram-v2
  [*] --> Connected: agent connects or heartbeats
  Connected --> Connected: heartbeat within 10s
  Connected --> Disconnected: single alarm sweep finds no heartbeat for 10s, marks agent absent immediately
  Disconnected --> Connected: agent reconnects
  Connected --> [*]: explicit disconnect
```

The transition to Disconnected happens within one alarm invocation once the 10s threshold is crossed — there is no separate intermediate "Stale" sweep cycle that would push the effective bound past R9's 10s target.

### Assumptions

- Auth is a minimal API-key-per-agent model with an explicit per-document collaborator list (KTD9); no OAuth/human-identity flow ships in this plan.
- `prosemirror-markdown`'s default `markdown-it`-based parser configuration is extended with GFM plugins (tables, strikethrough, task lists) to match `remark-gfm`'s coverage; the exact plugin set is confirmed during U2 implementation.
- The exact Durable-Object-aware Vitest testing package (U1) is resolved at implementation time, not fixed here (resolved: `@cloudflare/vitest-pool-workers`, per U1).
- Reconstructing a section's ProseMirror doc at an arbitrary past `baseVersion` (KTD3) uses `y-prosemirror`'s snapshot-conversion utilities; the performance cost of this reconstruction under heavy concurrent writes is unvalidated until U3/U8 and is called out as a risk below.
- `prosemirror-view` imports cleanly in the Cloudflare Workers/workerd runtime as an unused peer dependency of `y-prosemirror`; confirmed plausible from its guarded module-scope browser-global checks, but not verified in workerd specifically until U2's early spike (see Risks & Dependencies).

### Output Structure

```
agentdoc/
  package.json
  wrangler.toml
  tsconfig.json
  vitest.config.ts
  .gitignore
  README.md
  src/
    types.ts
    crdt/
      section-doc.ts
      markdown-schema.ts
      recreate-transform.ts
      state-vector.ts
    durable-objects/
      section-do.ts
      document-coordinator-do.ts
    mcp/
      server.ts
      tools/
        documents.ts
        sections.ts
        coordination.ts
        change-awareness.ts
  test/
    crdt/
      recreate-transform.test.ts
      section-doc.test.ts
    durable-objects/
      section-do.test.ts
      document-coordinator-do.test.ts
    mcp/
      tools.test.ts
    load/
      scale-harness.test.ts
```

### Risks & Dependencies

- **Highest-uncertainty item, spike first:** whether `prosemirror-model`, `prosemirror-markdown`, and `y-prosemirror`'s headless conversion utilities actually run correctly inside the Cloudflare Workers/workerd runtime (not just Node) is unverified — `prosemirror-view` importing cleanly is plausible but unconfirmed in workerd specifically. U2's first test should be a minimal round-trip smoke check (parse markdown -> ProseMirror doc -> `y-prosemirror` conversion -> Yjs doc -> back) run under the Workers-pool test harness, before building the rest of U2 on top of it.
- The `recreate-transform` function (KTD3) has no maintained library to depend on — `prosemirror-recreate-transform` (archived) and `prosemirror-diff` (stale, low-quality) are reference material only, not dependencies. This is genuinely new code for the plan's most correctness-critical path; mitigated by property-based/fuzz testing in U2, not just example-based tests.
- Yjs-on-Durable-Objects transport glue (e.g. `y-durableobjects`) is community-maintained, not an official Cloudflare integration; treat it as reference material and implement persistence/compaction independently rather than depending on it directly.
- KTD3's diff-and-merge cost is proportional to the size of the changed subtree (not the whole section, unlike the earlier flat-text design), but still requires reconstructing a past ProseMirror doc at the agent's `baseVersion` on every write; at ~10k words/section and 50 concurrent agents, the scale target (R14) is a measured claim, not an assumption — U8's load harness is the evidence, not optional polish. A single section under heavy concurrent write contention (many agents targeting the same section, distinct from the cross-section isolation case) is the scenario most likely to expose this cost and is called out explicitly in U8.
- Durable Object storage per-value size limits could force early chunking in U3/U6 if the SQLite-backed storage behaves differently than expected; confirm current limits against Cloudflare docs during U3.
- Yjs's default garbage collection discards tombstones for deleted content over time; combined with KTD6's compaction, a `diffSince`/`baseVersion` reconstruction request older than the retention window could return an incomplete result. Construct section `Y.Doc`s with GC disabled (or a GC policy bounded to the same retention window as compaction) and document the resulting storage-growth trade-off in KTD6 during U3.
- A hosted Yjs sync-engine-only service (y-sweet, PartyKit) was considered in KTD1 as an alternative to building Durable Object persistence and compaction from scratch, and rejected for v1 to avoid an external hosted dependency; revisit if U3/U8 show the from-scratch persistence layer is materially harder to harden than expected.

### Sources & Research

- Yjs subdocuments — docs.yjs.dev/api/subdocuments; Liveblocks 1.6 subdocument support — liveblocks.io/blog/liveblocks-1-6-introducing-yjs-subdocuments-support. (Considered and superseded by the ProseMirror/`y-prosemirror` approach in KTD1 — subdocuments are a different mechanism this plan no longer uses.)
- Automerge's documented index-document/many-documents pattern and PushPin scaling caveat — automerge.org/docs/reference/concepts, GitHub discussion #894.
- Loro shallow/partial-loading claims — loro.dev.
- CodeCRDT (arXiv 2510.18893); Electric SQL "AI agents as CRDT peers with Yjs"; CHAP protocol — github.com/BrightbeamAI/chap (arXiv 2606.09751).
- `y-durableobjects` (github.com/napolab/y-durableobjects), `yjs-cf-ws-provider` (github.com/TimoWilhelm/yjs-cf-ws-provider) as Yjs-on-DO transport prior art.
- `prosemirror-model` README confirming no DOM requirement in its core `Node`/`Fragment`/`Schema` classes — github.com/prosemirror/prosemirror-model.
- `y-prosemirror` v1.3.x exported conversion functions (`prosemirrorJSONToYDoc`, `yDocToProsemirrorJSON`, `prosemirrorToYXmlFragment`, etc.) — github.com/yjs/y-prosemirror; Hocuspocus server-side hooks using the same headless conversion pattern — tiptap.dev/docs/hocuspocus/server/hooks.
- `prosemirror-recreate-transform` (archived) and `prosemirror-diff` (stale, low-star) as reference material for the hand-built `recreate-transform` step in KTD3 — no maintained whole-document-diff library exists for ProseMirror.
- Milkdown confirmed not headless-capable (its `Editor` requires a DOM root and a live `EditorView`) — github.com/Milkdown/milkdown, deepwiki.com/Milkdown/milkdown/4.5-prosemirror-state-and-view; `prosemirror-markdown` confirmed DOM-free (depends only on `markdown-it` and `prosemirror-model`) and used instead.
- Cloudflare Durable Object limits (SQLite storage, WebSocket Hibernation API, request throughput) and the Agents SDK `McpAgent` pattern, per current Cloudflare documentation.
- TanStack Start's official Cloudflare deployment guide, for the future frontend phase.

---

## Implementation Units

### U1. Repo scaffolding & tooling

- Goal: stand up a Bun + TypeScript + Cloudflare Workers project that installs, type-checks, and runs a Durable-Object-aware test suite locally.
- Requirements: enables R12, R13, R14.
- Dependencies: none.
- Files: package.json, tsconfig.json, wrangler.toml, vitest.config.ts, .gitignore, README.md, src/types.ts.
- Approach: Bun as package manager and script/test runner; Wrangler/workerd as the deploy target (KTD8); a Durable-Object-aware Vitest pool for DO tests (exact package confirmed at implementation time, OQ3).
- Execution note: mostly scaffolding and config; prefer an install-and-boot smoke check over unit coverage for this unit.
- Test scenarios: Test expectation: none -- scaffolding unit, no behavior to test.
- Verification: `bun install` succeeds; `bunx tsc --noEmit` passes; `bunx wrangler dev` boots and a placeholder Worker responds to a health-check fetch.

### U2. Markdown to CRDT diff/merge engine (ProseMirror + y-prosemirror)

- Goal: implement the base-versioned diff-and-merge bridge (KTD3) as a standalone, networking-free library, on top of `prosemirror-model`, `prosemirror-markdown`, and `y-prosemirror`.
- Requirements: R1, R3, R4.
- Dependencies: U1.
- Files: src/crdt/section-doc.ts, src/crdt/markdown-schema.ts, src/crdt/recreate-transform.ts, src/crdt/state-vector.ts, test/crdt/recreate-transform.test.ts, test/crdt/section-doc.test.ts.
- Execution note: write and run the headless round-trip smoke check (parse markdown -> ProseMirror doc -> `y-prosemirror` conversion -> `Y.Doc` -> back) under the Workers-pool test harness FIRST, before building anything else in this unit — this validates the plan's highest-uncertainty risk (whether this toolchain runs correctly in workerd, not just Node) before more code depends on it.
- Approach: `markdown-schema.ts` defines a ProseMirror schema covering CommonMark + GFM (paragraph, heading, list/listItem, code block, blockquote, table, thematic break; inline marks: strong, emphasis, code, link, image) plus an opaque pass-through node type for content `prosemirror-markdown`'s parser doesn't map to a first-class node (YAML frontmatter, math, custom containers, unrecognized raw HTML), so nothing an agent submits is ever silently dropped. `section-doc.ts` wraps one `Y.Doc`/`Y.XmlFragment` per section (bound via `y-prosemirror`'s `prosemirrorToYXmlFragment`/`yXmlFragmentToProseMirrorRootNode`); `renderMarkdown(doc)` serializes the live doc to markdown via `prosemirror-markdown`; `applyMarkdown(doc, baseVersion, newMarkdown)` reconstructs the ProseMirror doc as it existed at `baseVersion` (via `y-prosemirror`'s conversion applied to a Yjs snapshot, not the live doc), parses `newMarkdown` into a fresh ProseMirror doc, computes a `Transform` via `recreate-transform.ts` between the two, and applies that `Transform`'s `Step`s to the live Yjs-bound doc, letting `y-prosemirror`'s sync machinery turn them into Yjs operations; `diffSince(doc, stateVector)` uses `Y.encodeStateAsUpdate` internally but returns a markdown-level unified diff per KTD5. `baseVersion` is opaque to callers outside this module.
- Technical design (directional):
  ```
  applyMarkdown(doc, baseVersion, newMarkdown):
    baseDoc = yDocToProsemirrorJSON(snapshotAt(doc, baseVersion))   // reconstruct, not live read
    newDoc = parseMarkdown(newMarkdown, markdownSchema)
    transform = recreateTransform(baseDoc, newDoc)                  // hand-built, KTD3
    applyStepsToLiveYjsBoundDoc(doc, transform.steps)                // y-prosemirror sync turns these into Yjs ops
  ```
- Test scenarios:
  - Smoke (run first, per Execution note): a markdown string round-trips through parse -> ProseMirror doc -> `y-prosemirror` Yjs conversion -> back to a ProseMirror doc -> serialize, unchanged in meaning, inside the Workers-pool test environment specifically.
  - Happy path: applying a markdown string (`baseVersion` = initial empty state) to an empty section produces a doc matching that string when serialized back.
  - Happy path: two sequential non-conflicting edits (appends), each based on the version returned by the prior call, converge to the concatenation.
  - Edge case: applying identical markdown twice (same base) produces no spurious operations.
  - Edge case: applying an empty string clears all content based at the prior version.
  - Integration (the core convergence proof): two `applyMarkdown` calls, both anchored to the SAME base version — one editing one paragraph, the other editing a different paragraph — are applied in sequence to the same live doc; the result contains both agents' distinct changes with no data loss, in either application order, and the result is a schema-valid ProseMirror doc. Covers R3.
  - Integration (nested-structure convergence): the same proof as above but with edits inside a nested list item and a table cell respectively, proving structural safety goes deeper than top-level blocks.
  - Regression guard: construct the same concurrent scenario using a diff computed against the doc's live current state instead of the shared base version, and assert this naive approach loses the first agent's change — proving why base-anchored diffing (not live-state diffing) is required.
  - Property-based: generate many randomized pairs of (base doc, two divergent edits) and assert, across all runs, that no content is ever lost and the merged result always validates against the ProseMirror schema — since `recreate-transform`'s matching heuristic can't be proven optimal, this is the actual proof of the properties that matter (see KTD3's correctness note).
  - Integration: an edit based on a version several updates behind the live doc (simulating an agent reconnecting after 5 minutes offline, per R4) still merges correctly against the live doc's current content.
  - Integration (import safety): a markdown file containing an unsupported construct (e.g. YAML frontmatter or a custom container) round-trips through parse -> doc -> serialize with that content preserved verbatim via the opaque pass-through node, not dropped or mangled.
  - Edge case: a ~10k-word section diffs and applies within an acceptable perf budget (threshold set at implementation time), including the cost of reconstructing the base snapshot and computing the Transform.
- Verification: `bun test test/crdt` passes; the convergence tests assert both concurrent changes are present regardless of application order and the merged doc is schema-valid; the regression-guard test asserts the live-state-diff approach fails the same scenario; the property-based test runs enough generated cases to be a meaningful proof, not a token check.

### U3. SectionDurableObject

- Goal: host one section's Yjs doc in a Durable Object with durable persistence and RPC read/update/diff methods.
- Requirements: R1, R3, R5, R13, R14.
- Dependencies: U1, U2.
- Files: src/durable-objects/section-do.ts, test/durable-objects/section-do.test.ts, wrangler.toml (DO bindings).
- Approach: hydrate the in-memory `Y.Doc` from DO storage on first access after cold start/hibernation; expose `readMarkdown()` (returns markdown plus the current `baseVersion`), `updateMarkdown(newMarkdown, baseVersion)` (uses U2, persists via KTD6's snapshot+log approach), `diffSince(stateVectorBase64)`. No WebSocket handling ships in this unit or this plan — the future live-editing path is a Scope Boundaries follow-up with no code or test surface here, so there is no unauthenticated connection path to secure or characterize.
- Execution note: add characterization coverage for hibernation/rehydration behavior before relying on it.
- Test scenarios:
  - Happy path: `updateMarkdown` then `readMarkdown` returns the new content and an updated `baseVersion`.
  - Happy path: content persists across a simulated hibernation/rehydration cycle. Covers R13.
  - Edge case: `readMarkdown` on a freshly created section returns an empty string, not an error.
  - Integration: two `updateMarkdown` calls anchored to the same `baseVersion` both land through the persisted storage path, matching U2's convergence proof end-to-end. Covers R3.
  - Integration: an `updateMarkdown` call anchored to a `baseVersion` several updates behind current still merges correctly (proves the DO-layer persistence path preserves U2's base-anchored merge property, not just the in-memory engine). Covers R3, R4.
  - Integration: `diffSince` with a stale state vector returns the changes since that point; with the current state vector returns an empty diff.
- Verification: `bun test test/durable-objects/section-do.test.ts` passes using the Workers-pool test harness; a manual `wrangler dev` smoke test confirms a section's state survives a dev-server restart when using persisted local storage.

### U4. DocumentCoordinatorDurableObject: section index & metadata

- Goal: host the ordered section list, document metadata, collaborator list, and structural CRUD, routing content reads/writes to the correct SectionDO only after verifying the calling agent is a collaborator.
- Requirements: R2, R5, R6, R13, R15.
- Dependencies: U1, U3.
- Files: src/durable-objects/document-coordinator-do.ts, test/durable-objects/document-coordinator-do.test.ts.
- Approach: store an ordered `{sectionId, title, createdAt}` array plus document title and an explicit collaborator list (agent identities) in the coordinator's own DO storage (plain structured storage, not CRDT, since structural ops are coarse-grained); `create_section(afterSectionId?)` inserts into the array and lazily instantiates the SectionDO via `env.SECTION_DO.getByName(`${docId}:${sectionId}`)`; `list_sections()` returns IDs and titles only, never content, per R6. Every method that accepts a calling-agent identity checks it against the collaborator list before doing anything else, including before proxying to a SectionDO — this is the single enforcement point for R15/KTD9, since SectionDO is never called except through this coordinator.
- Test scenarios:
  - Happy path: creating three sections in sequence produces the expected order; `list_sections` returns IDs and titles only.
  - Happy path: `create_section(afterSectionId=X)` inserts immediately after X.
  - Edge case: deleting a section removes it from the index.
  - Edge case: `get_metadata` on a zero-section document returns an empty section list, not an error.
  - Integration: `list_sections` on a 50-section document returns without reading any SectionDO's content (assert via a call-count/spy). Directly proves R5/R6.
  - Integration: an agent not on the document's collaborator list is rejected on every method that accepts a calling-agent identity (list_sections, get_metadata, section proxy calls), and does not appear in `list_documents` results elsewhere in the tool surface. Covers R15.
- Verification: `bun test test/durable-objects/document-coordinator-do.test.ts` passes; the spy assertion confirms zero SectionDO content reads during `list_sections`; the non-collaborator test confirms rejection before any SectionDO call is made.

### U5. Coordination layer: claims & presence

- Goal: implement advisory section claims and document-wide presence/awareness on the coordinator DO.
- Requirements: R7, R8, R9.
- Dependencies: U4.
- Files: src/durable-objects/document-coordinator-do.ts (extend), test/durable-objects/document-coordinator-do.test.ts (extend).
- Approach: claims stored as `{sectionId -> {agentId, claimedAt}}`, cleared explicitly on `release`; claims are never consulted by `update_section` (enforced by construction — SectionDO has no reference to the claim table), directly implementing KTD4/R7. Presence roster `{agentId -> {connectedAt, lastSeenAt, status, currentSectionId}}` updated on connect/heartbeat, where `currentSectionId` is set from the agent's own claim/read activity (derived from the claims table and recent tool calls, not a separate signal the agent has to report) so `get_awareness_state` answers both "who's connected" and "what are they doing" per R9; a DO alarm at a sub-10s interval sweeps the roster and marks stale agents disconnected in the same invocation (see the Presence lifecycle diagram in High-Level Technical Design).
- Test scenarios:
  - Happy path: `claim_section` then `read_claims` shows the claiming agent; `release_section` clears it.
  - Happy path: an agent connecting is reflected in `get_awareness_state` immediately, including which section it currently has claimed. Covers R9's "what they're doing" dimension.
  - Edge case: claiming an already-claimed section overwrites the prior claim without rejection. Covers R7 ("signal, not mutex").
  - Integration: agent A claims section 3; agent B calls `update_section` on section 3 directly; the write succeeds and merges normally. Covers R7.
  - Integration: after a simulated heartbeat stop, the alarm sweep marks the agent disconnected within the bound, in one invocation. Covers R9.
- Verification: `bun test` covering the extended coordinator suite; a test using the Workers-pool's time-control utilities (or a manually-invoked sweep function) confirms the staleness transition.

### U6. Change awareness: subscriptions & diffs

- Goal: expose real-time change notifications and version-scoped diffs for a document/section.
- Requirements: R10, R11, R15.
- Dependencies: U3, U4.
- Files: src/durable-objects/section-do.ts (extend: broadcast hook), src/mcp/tools/change-awareness.ts, test/mcp/tools.test.ts.
- Approach: the coordinator verifies the subscribing agent is a collaborator (R15) before the `subscribe` MCP tool opens anything. Once verified, the MCP Worker's `subscribe` handler opens a WebSocket connection to the target SectionDO (the standard Worker-to-Durable-Object WebSocket client pattern) and relays messages received on that connection into an agent-facing SSE stream — this is the concrete cross-DO transport connecting a SectionDO's broadcast to the MCP layer. SectionDO broadcasts a change event (new state vector + markdown diff, per KTD5) to its open WebSocket listeners on every successful `updateMarkdown`. `get_diff_since(sectionId, version)` wraps U3's `diffSince` directly, also gated on the same collaborator check.
- Test scenarios:
  - Happy path: subscribing to a section, then updating it, delivers a notification with the correct diff.
  - Happy path: `get_diff_since` called with the pre-update version returns exactly that update's diff.
  - Edge case: `get_diff_since` called with the current version returns an empty diff, not an error.
  - Integration: two subscribers on the same section both receive the same update notification.
  - Integration: an agent not on the document's collaborator list is rejected when calling `subscribe` or `get_diff_since`, before any WebSocket connection to the SectionDO is opened. Covers R15.
- Verification: `bun test` covering change-awareness paths; a manual smoke test with two concurrent SSE clients against a local `wrangler dev` instance confirms both receive a live update.

### U7. MCP server & full tool surface

- Goal: wire the complete PRD tool surface as MCP tools routing into the DOs from U3-U6.
- Requirements: R2, R5, R6, R7, R8, R9, R10, R11, R12, R15.
- Dependencies: U3, U4, U5, U6.
- Files: src/mcp/server.ts, src/mcp/tools/documents.ts, src/mcp/tools/sections.ts, src/mcp/tools/coordination.ts, src/mcp/tools/change-awareness.ts, test/mcp/tools.test.ts.
- Approach: Cloudflare Agents SDK `McpAgent` (KTD7), Streamable HTTP transport; each tool handler resolves the target DO via `getByName` and calls its RPC methods; minimal API-key auth per KTD9, enforced at the coordinator (U4/U5) for every call. `read_section` returns `{markdown, baseVersion}`; `update_section` takes `{sectionId, markdown, baseVersion}` and returns the merged `{markdown, baseVersion}` per KTD3.
- Test scenarios:
  - Happy path: full lifecycle via MCP tools only — create doc, create section, claim, read, update (using the `baseVersion` from the read), release, delete. Covers Success Criterion #5.
  - Happy path: `list_documents` returns only documents the calling agent has access to. Covers R15.
  - Edge case: calling a tool with an unknown docId/sectionId returns a clear not-found error, not a crash.
  - Edge case: a tool call with a missing or invalid API key is rejected before reaching any DO.
  - Edge case: an agent not on a document's collaborator list is excluded from `list_documents` and rejected on a direct `read_section`/`update_section` call against a known docId. Covers R15.
  - Integration: `read_section` on section 3 of a 50-section doc returns only section 3's content. Covers Success Criterion #2.
  - Integration: two agents' `read_section` -> `update_section` round-trips on the same section, both anchored to the same `baseVersion`, converge with neither agent's edit lost — the MCP-layer end-to-end proof of KTD3. Covers Success Criterion #1.
- Verification: `bun test test/mcp/tools.test.ts` passes; a manual MCP client (or the MCP inspector) walks the full tool surface against a local `wrangler dev` instance.

### U8. Persistence hardening & scale/offline validation

- Goal: implement update-log compaction (KTD6) and validate scale and offline-merge success criteria under a load harness.
- Requirements: R3, R4, R13, R14.
- Dependencies: U3, U7.
- Files: src/durable-objects/section-do.ts (extend: compaction routine), test/load/scale-harness.test.ts.
- Approach: an alarm-triggered routine periodically snapshots via `Y.encodeStateAsUpdate` and truncates the prior update log once the snapshot is durable; a load harness simulates N concurrent agents issuing `update_section` calls against a shared section, and a simulated 5-minute-offline-then-reconnect scenario, using U2's engine directly.
- Execution note: treat the load harness's measured results as the primary verification artifact for this unit, not just pass/fail assertions.
- Test scenarios:
  - Happy path: compaction reduces stored update-log size after N updates while `readMarkdown` output is unchanged before and after.
  - Edge case: compaction running concurrently with an in-flight `updateMarkdown` does not lose or corrupt the in-flight update.
  - Integration: an agent's locally-buffered edits (simulating 5 minutes offline, anchored to the `baseVersion` it last read) merge into the section's current state on reconnect without manual intervention, with no loss of either side's edits. Covers Success Criterion #3.
  - Integration: a harness issuing concurrent updates from 50 simulated agents across 100 sections converges all updates with no observed latency growth attributable to unrelated sections' activity; measured latency numbers are logged for review. Covers Success Criterion #4.
  - Integration: a harness concentrating a large share of the 50 simulated agents' writes on a single shared section (distinct from the cross-section case above) measures whether per-write base-snapshot reconstruction plus DO request serialization causes latency degradation under hot-section contention; results are logged for review alongside the cross-section numbers.
  - Edge case: concurrent edits that restructure overlapping markdown at scale-harness volume (e.g., many agents reflowing lists and editing table cells across 100 sections) converge to schema-valid ProseMirror docs under real load, extending U2's property-based proof from isolated pairs to the full concurrent-agent scenario.
- Verification: `bun test test/load/scale-harness.test.ts` passes and its logged latency results (both cross-section and hot-section) are reviewed against the scale target before declaring this unit done.

---

## Verification Contract

| Command | Applies to | Gate |
|---|---|---|
| `bun install` | all units | dependencies resolve cleanly |
| `bunx tsc --noEmit` | all units | no type errors |
| `bun test` | U2-U8 | full suite green, including DO-aware tests via the Workers test pool |
| `bunx wrangler dev` manual smoke (health check) | U1 | Worker boots; placeholder responds to a health-check fetch |
| `bunx wrangler dev` manual smoke (persistence) | U3 | a section's state survives a dev-server restart |
| `bunx wrangler dev` manual smoke (SSE) | U6 | two concurrent SSE clients both receive a live update |
| `bunx wrangler dev` manual smoke (MCP lifecycle) | U7 | full MCP tool lifecycle works end-to-end locally |
| `bun test test/load/scale-harness.test.ts` logged results reviewed | U8 | measured latency/convergence evidence against Success Criteria #1, #3, #4, including hot-section contention |

## Definition of Done

- All 8 implementation units complete, with `bun test` green and `bunx tsc --noEmit` clean.
- A manual `wrangler dev` walkthrough exercises the full MCP tool lifecycle (Success Criterion #5).
- The U8 load harness demonstrates: convergence under concurrent same-section edits (#1), scoped reads (#2), offline/reconnect merge (#3), and no cross-section latency degradation at 50 agents / 100 sections (#4).
- Any rejected spike code (for example, a Loro or Automerge prototype explored and set aside per KTD1) is removed from the diff, not left in place.
- Open Questions below are either resolved during implementation or explicitly carried forward as documented follow-up.

## Open Questions

- OQ1 (deferred): exact diff algorithm/library for the markdown-to-Yjs-ops bridge — resolved during U2 implementation.
- OQ2 (deferred): auth/ACL model beyond the minimal API-key-per-agent assumption (KTD9) — sufficient for v1; human-identity auth deferred to the frontend phase.
- OQ3 (deferred): exact Durable-Object-aware Vitest testing package/version — confirmed during U1.
- OQ4 (deferred): re-evaluate Loro as a performance optimization once the Yjs path is proven at the 50-agent/100-section scale target.
- OQ5 (deferred): the performance cost of KTD3's base-version snapshot reconstruction under heavy concurrent writes is unvalidated until U3/U8; if it proves too costly, revisit the ephemeral-Yjs-session alternative noted in KTD3.
- OQ6 (deferred): exact `markdown-it` plugin set for `prosemirror-markdown` needed to match `remark-gfm`'s table/strikethrough/task-list coverage — confirmed during U2.
- OQ7 (deferred, highest-priority spike): whether `prosemirror-view` imports cleanly as an unused peer dependency inside the Cloudflare Workers/workerd runtime — confirmed by U2's first test, per its Execution note; if it fails, this is a stop-condition per the Goal Capsule, not a silent workaround.

None of these block implementation readiness; all are resolvable during the units that touch them.
