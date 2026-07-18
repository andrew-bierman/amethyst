import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types.ts";
import type { SectionSnapshot } from "./section-do.ts";
import { sectionDoName } from "./section-routing.ts";

/**
 * One entry in a document's ordered section index (R2). Deliberately never
 * carries section content -- `listSections` returns exactly this shape
 * (minus `createdAt`), so there is no content field to accidentally leak
 * (R6).
 */
export interface SectionIndexEntry {
  sectionId: string;
  title: string;
  createdAt: number;
}

/** `listSections` result shape: IDs and titles only, never content (R6). */
export interface SectionListEntry {
  sectionId: string;
  title: string;
}

/** `getMetadata` result shape: never includes section content (R6). */
export interface DocumentMetadataSnapshot {
  title: string;
  sectionCount: number;
  collaborators: string[];
}

/**
 * `readClaims` result shape (R8): the current claim on one section. Only
 * claimed sections appear -- there is no entry for an unclaimed section.
 */
export interface SectionClaim {
  sectionId: string;
  agentId: string;
  claimedAt: number;
}

/** An agent's connection state in the awareness roster. */
export type PresenceStatus = "connected" | "disconnected";

/**
 * `getAwarenessState` result shape (R9): one roster entry per agent that has
 * ever connected/heartbeated on this document.
 */
export interface PresenceSnapshot {
  agentId: string;
  connectedAt: number;
  lastSeenAt: number;
  status: PresenceStatus;
  /** Derived from the agent's own claim/read/write activity -- see `#touchPresence`. */
  currentSectionId: string | null;
}

/** Internal claim record (U5/R7). Advisory only -- never consulted by `updateSectionContent`. */
interface ClaimRecord {
  agentId: string;
  claimedAt: number;
}

/** Internal presence-roster record (U5/R9). */
interface PresenceRecord {
  connectedAt: number;
  lastSeenAt: number;
  status: PresenceStatus;
  currentSectionId: string | null;
}

/** The coordinator's own persisted state -- plain structured storage, not CRDT (KTD4's reasoning applies here too: coarse-grained structural ops don't need conflict-free merge). */
interface CoordinatorState {
  title: string;
  collaborators: string[];
  sections: SectionIndexEntry[];
  /** `{sectionId -> claim}` (KTD4/R7). Never read by `updateSectionContent`. */
  claims: Record<string, ClaimRecord>;
  /** `{agentId -> presence}` (KTD4/R9). */
  presence: Record<string, PresenceRecord>;
}

/**
 * Exported so tests can seed/inspect persisted coordinator state directly
 * via the Workers-pool test harness's `runInDurableObject` (e.g. to
 * backdate `lastSeenAt` for the alarm-sweep disconnect test without a real
 * 10s wait). Not part of the RPC surface.
 */
export const STORAGE_KEY = "coordinator-state";

/** Disconnect threshold for presence (R9): a `lastSeenAt` older than this is stale. */
const DISCONNECT_THRESHOLD_MS = 10_000;

/** Alarm sweep cadence -- comfortably under R9's 10s bound so staleness is caught in one sweep, not two (KTD4/Presence lifecycle). */
const PRESENCE_SWEEP_INTERVAL_MS = 5_000;

function emptyState(): CoordinatorState {
  return { title: "", collaborators: [], sections: [], claims: {}, presence: {} };
}

/**
 * Thrown when `callerAgentId` is not on the document's collaborator list.
 * Every RPC method that accepts a caller identity checks this BEFORE doing
 * anything else -- including before any SectionDO is touched -- so this is
 * the single enforcement point for R15/KTD9: a SectionDO is never reachable
 * except through this coordinator's routing.
 */
export class NotCollaboratorError extends Error {
  constructor(agentId: string) {
    super(`Agent "${agentId}" is not a collaborator on this document.`);
    this.name = "NotCollaboratorError";
  }
}

/** Thrown when a `sectionId` isn't present in the document's section index. */
export class SectionNotFoundError extends Error {
  constructor(sectionId: string) {
    super(`Section "${sectionId}" was not found in this document's section index.`);
    this.name = "SectionNotFoundError";
  }
}

/**
 * Hosts a single document's section index, title, collaborator list (U4 /
 * KTD2 / KTD9), and claims/presence roster (U5 / KTD4), routing content
 * reads/writes to the correct SectionDurableObject only after verifying the
 * calling agent is a collaborator.
 *
 * Like SectionDO, state is hydrated from Durable Object storage inside
 * `blockConcurrencyWhile` in the constructor, so every RPC method sees a
 * fully-hydrated instance regardless of cold start/hibernation.
 */
export class DocumentCoordinatorDurableObject extends DurableObject<Env> {
  #state: CoordinatorState | undefined;
  #ready: Promise<void>;
  /** Mirrors whether a disconnect-sweep alarm is currently pending -- see `#ensureAlarmScheduled`. */
  #alarmScheduled = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      // Independent reads, no data dependency between them.
      const [stored, alarm] = await Promise.all([
        ctx.storage.get<Partial<CoordinatorState>>(STORAGE_KEY),
        ctx.storage.getAlarm(),
      ]);
      // Defaults `claims`/`presence` for state persisted before U5 introduced
      // them; `stored`'s own fields always win when present.
      this.#state = stored ? { ...emptyState(), ...stored } : emptyState();
      this.#alarmScheduled = alarm !== null;
    });
  }

  async #getState(): Promise<CoordinatorState> {
    await this.#ready;
    // Always set once `#ready` resolves; the non-null assertion documents
    // that invariant rather than papering over a real possibility of `undefined`.
    return this.#state!;
  }

  async #persist(state: CoordinatorState): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEY, state);
  }

  /** Throws `NotCollaboratorError` unless `callerAgentId` is on the collaborator list. */
  #assertCollaborator(state: CoordinatorState, callerAgentId: string): void {
    if (!state.collaborators.includes(callerAgentId)) {
      throw new NotCollaboratorError(callerAgentId);
    }
  }

  #assertSectionExists(state: CoordinatorState, sectionId: string): void {
    if (!state.sections.some((entry) => entry.sectionId === sectionId)) {
      throw new SectionNotFoundError(sectionId);
    }
  }

  /** This document's own `docId`, as it names the coordinator itself (`getByName(docId)`). */
  #docId(): string {
    return this.ctx.id.name ?? this.ctx.id.toString();
  }

  /**
   * Creates or refreshes `agentId`'s presence-roster entry (KTD4/R9):
   * `lastSeenAt` is bumped to now and `status` flips back to `"connected"`
   * (covering reconnect-after-disconnect), and `currentSectionId` is
   * updated only when `currentSectionId` is explicitly passed -- the
   * derived "what are they doing" signal, sourced from the agent's own
   * claim/read/write calls rather than a separate self-reported field.
   * Pure in-memory mutation; callers are responsible for persisting.
   */
  #touchPresence(state: CoordinatorState, agentId: string, currentSectionId?: string): void {
    const now = Date.now();
    const existing = state.presence[agentId];
    if (existing === undefined) {
      state.presence[agentId] = {
        connectedAt: now,
        lastSeenAt: now,
        status: "connected",
        currentSectionId: currentSectionId ?? null,
      };
      return;
    }
    existing.lastSeenAt = now;
    existing.status = "connected";
    if (currentSectionId !== undefined) {
      existing.currentSectionId = currentSectionId;
    }
  }

  /**
   * Schedules the disconnect-sweep alarm (KTD4) if one isn't already
   * pending. Deliberately does NOT push an already-scheduled alarm further
   * out on every heartbeat -- that would let a busy agent's traffic delay
   * detection of a DIFFERENT, genuinely stale agent past R9's 10s bound.
   *
   * Tracked via an in-memory flag rather than a `ctx.storage.getAlarm()`
   * read on every call: this method runs on every content read/write/claim/
   * heartbeat (the system's actual hot path), and this instance is the only
   * writer of its own alarm, so nothing external can invalidate the flag
   * between calls. Initialized from storage once, in the constructor, so a
   * post-hibernation wake still reflects a truly-pending alarm rather than
   * assuming none exists.
   */
  async #ensureAlarmScheduled(): Promise<void> {
    if (this.#alarmScheduled) return;
    await this.ctx.storage.setAlarm(Date.now() + PRESENCE_SWEEP_INTERVAL_MS);
    this.#alarmScheduled = true;
  }

  /**
   * Shared tail for every method that represents "this agent did something"
   * (a read, a write, a claim, or a bare heartbeat): records presence
   * activity, persists, and ensures the disconnect-sweep alarm is scheduled.
   * `sectionId` is passed only when the activity is section-scoped (read/
   * write/claim); a bare `heartbeat` omits it, matching `#touchPresence`'s
   * own "leave `currentSectionId` unchanged when not given" contract.
   */
  async #recordActivity(state: CoordinatorState, callerAgentId: string, sectionId?: string): Promise<void> {
    this.#touchPresence(state, callerAgentId, sectionId);
    await this.#persist(state);
    await this.#ensureAlarmScheduled();
  }

  /**
   * Adds `agentId` to the document's collaborator list (the data model half
   * of KTD9; how identities are authenticated/minted is U7's MCP-layer
   * concern). Bootstraps: a document with no collaborators yet has nobody to
   * check `callerAgentId` against, so the first call seeds the list
   * unconditionally; once at least one collaborator exists, only an
   * existing collaborator may add another.
   */
  async addCollaborator(agentId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    if (state.collaborators.length > 0) {
      this.#assertCollaborator(state, callerAgentId);
    }
    if (!state.collaborators.includes(agentId)) {
      state.collaborators.push(agentId);
      await this.#persist(state);
    }
  }

  /** Sets the document's title. Same bootstrap rule as `addCollaborator`. */
  async setTitle(title: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    if (state.collaborators.length > 0) {
      this.#assertCollaborator(state, callerAgentId);
    }
    state.title = title;
    await this.#persist(state);
  }

  /**
   * Inserts a new section into the ordered index, immediately after
   * `afterSectionId` if given, otherwise at the end (R2). Does not touch any
   * SectionDO -- a section's Yjs doc is created lazily on first content
   * access, per SectionDO's own constructor (U3).
   */
  async createSection(
    title: string,
    afterSectionId: string | undefined,
    callerAgentId: string,
  ): Promise<SectionIndexEntry> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);

    const entry: SectionIndexEntry = {
      sectionId: crypto.randomUUID(),
      title,
      createdAt: Date.now(),
    };

    if (afterSectionId === undefined) {
      state.sections.push(entry);
    } else {
      const index = state.sections.findIndex((s) => s.sectionId === afterSectionId);
      if (index === -1) throw new SectionNotFoundError(afterSectionId);
      state.sections.splice(index + 1, 0, entry);
    }

    await this.#persist(state);
    return entry;
  }

  /** Removes a section from the index (R2). Does not delete the SectionDO's own durable storage. */
  async deleteSection(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    state.sections = state.sections.filter((entry) => entry.sectionId !== sectionId);
    await this.#persist(state);
  }

  /**
   * Returns section IDs and titles only -- NEVER content (R6). Does not
   * touch any SectionDO: the index is entirely local, structured DO storage.
   */
  async listSections(callerAgentId: string): Promise<SectionListEntry[]> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    return state.sections.map(({ sectionId, title }) => ({ sectionId, title }));
  }

  /** Document title, section count, and collaborator list -- never section content (R6). */
  async getMetadata(callerAgentId: string): Promise<DocumentMetadataSnapshot> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    return {
      title: state.title,
      sectionCount: state.sections.length,
      collaborators: [...state.collaborators],
    };
  }

  /**
   * Verifies `callerAgentId` is a collaborator on this document (R15),
   * throwing `NotCollaboratorError` otherwise, with no other side effect --
   * no presence touch, no persist. Exposed (unlike the private
   * `#assertCollaborator` this delegates to) for U6's change-awareness
   * handlers (`src/mcp/tools/change-awareness.ts`), which need to gate
   * `subscribe`/`getDiffSince` on collaborator status BEFORE opening any
   * WebSocket or RPC call to a SectionDO, without going through a method
   * like `getSectionContent` that would also touch presence as a side
   * effect.
   */
  async assertCollaborator(callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
  }

  /**
   * Proxies to the target SectionDO's `readMarkdown()`, but ONLY after
   * verifying `callerAgentId` is a collaborator -- a SectionDO is never
   * reachable except through this coordinator's routing, so this check is
   * the single enforcement point for R15/KTD9.
   */
  async getSectionContent(sectionId: string, callerAgentId: string): Promise<SectionSnapshot> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    const stub = this.env.SECTION_DO.getByName(sectionDoName(this.#docId(), sectionId));
    const snapshot = await stub.readMarkdown();

    // Reading a section is activity signal for presence (R9). Never
    // consults or touches `state.claims`.
    await this.#recordActivity(state, callerAgentId, sectionId);

    return snapshot;
  }

  /**
   * Proxies to the target SectionDO's `updateMarkdown()`, same collaborator
   * check first. Deliberately never reads or checks `state.claims` -- a
   * claim on `sectionId` (however recent) never blocks or is consulted by
   * this write (R7/KTD4); this is enforced by construction, not a runtime
   * check that could be bypassed.
   */
  async updateSectionContent(
    sectionId: string,
    newMarkdown: string,
    baseVersion: string,
    callerAgentId: string,
  ): Promise<SectionSnapshot> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    const stub = this.env.SECTION_DO.getByName(sectionDoName(this.#docId(), sectionId));
    const snapshot = await stub.updateMarkdown(newMarkdown, baseVersion);

    await this.#recordActivity(state, callerAgentId, sectionId);

    return snapshot;
  }

  /**
   * Advisory claim on a section (R7). Overwrites any prior claim
   * unconditionally, without rejection -- claims are a signal, not a
   * mutex, so there is nothing to conflict with. Never consulted by
   * `updateSectionContent`.
   */
  async claimSection(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    state.claims[sectionId] = { agentId: callerAgentId, claimedAt: Date.now() };
    await this.#recordActivity(state, callerAgentId, sectionId);
  }

  /**
   * Releases the claim on a section, if any (R7). A no-op, not an error,
   * when the section currently has no claim -- releasing is idempotent.
   */
  async releaseSection(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);
    this.#assertSectionExists(state, sectionId);

    delete state.claims[sectionId];
    await this.#persist(state);
  }

  /**
   * Current claim state across every claimed section in the document
   * (R8). Unclaimed sections simply don't appear -- this is not a full
   * per-section map padded with nulls.
   */
  async readClaims(callerAgentId: string): Promise<SectionClaim[]> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);

    return Object.entries(state.claims).map(([sectionId, claim]) => ({
      sectionId,
      agentId: claim.agentId,
      claimedAt: claim.claimedAt,
    }));
  }

  /**
   * Registers the calling agent's presence and refreshes `lastSeenAt`
   * (R9). Idempotent: creates the roster entry on first call, refreshes it
   * (and flips `status` back to `"connected"` on reconnect) on every
   * subsequent call.
   */
  async heartbeat(callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);

    await this.#recordActivity(state, callerAgentId);
  }

  /**
   * Document-wide presence/awareness: who's connected and what section
   * each is currently focused on (R9).
   */
  async getAwarenessState(callerAgentId: string): Promise<PresenceSnapshot[]> {
    const state = await this.#getState();
    this.#assertCollaborator(state, callerAgentId);

    return Object.entries(state.presence).map(([agentId, presence]) => ({
      agentId,
      ...presence,
    }));
  }

  /**
   * Disconnect-detection sweep (R9/KTD4), invoked by the Durable Objects
   * Alarms API at `PRESENCE_SWEEP_INTERVAL_MS` cadence. Any `"connected"`
   * agent whose `lastSeenAt` exceeds `DISCONNECT_THRESHOLD_MS` is marked
   * `"disconnected"` in THIS SAME invocation -- there is no intermediate
   * "stale" cycle spanning two sweeps, matching the plan's Presence
   * lifecycle diagram (Connected -> Disconnected directly) so the
   * effective bound never exceeds R9's 10s target. Reschedules itself only
   * while at least one agent remains connected; a fully-quiet document
   * lets the alarm lapse until the next `heartbeat`/claim/read/write call
   * reschedules it.
   */
  override async alarm(): Promise<void> {
    const state = await this.#getState();
    const now = Date.now();
    let anyStillConnected = false;
    let changed = false;

    for (const presence of Object.values(state.presence)) {
      if (presence.status !== "connected") continue;
      if (now - presence.lastSeenAt > DISCONNECT_THRESHOLD_MS) {
        presence.status = "disconnected";
        changed = true;
      } else {
        anyStillConnected = true;
      }
    }

    // The common case is a tick where nobody actually crossed the
    // disconnect threshold -- skip the full-state write when so, since
    // nothing observable changed.
    if (changed) {
      await this.#persist(state);
    }

    if (anyStillConnected) {
      await this.ctx.storage.setAlarm(Date.now() + PRESENCE_SWEEP_INTERVAL_MS);
    } else {
      // Mirrors the fact that no alarm remains pending -- the next
      // heartbeat/claim/read/write call must re-schedule one itself.
      this.#alarmScheduled = false;
    }
  }
}
