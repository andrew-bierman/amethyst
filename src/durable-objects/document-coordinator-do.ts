import { DurableObject } from "cloudflare:workers";
import { LEGACY_TENANT_ID, type TenantId } from "../auth/tenant.ts";
import { type DocumentCapability, type DocumentRole, roleHasCapability } from "../contracts/operations.ts";
import { observeOperation } from "../observability.ts";
import { bytesToBase64Url } from "../shared/base64.ts";
import type { Env } from "../types.ts";
import type { SectionSnapshot, SectionUpdateResult } from "./section-do.ts";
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

export interface MarkdownProjectionManifestEntry {
  sectionId: string;
  title: string;
  baseVersion: string;
}

/** A content-addressed, coordinator-ordered view of the complete document. */
export interface MarkdownProjection {
  revision: string;
  markdown: string;
  manifest: MarkdownProjectionManifestEntry[];
}

export class ProjectionChangedError extends Error {
  constructor() {
    super("The document changed while its Markdown projection was being captured.");
    this.name = "ProjectionChangedError";
  }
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

export type DocumentEventType = "content" | "structure" | "membership" | "claim" | "presence";
export interface DocumentEvent {
  cursor: number;
  type: DocumentEventType;
  occurredAt: number;
  actorId: string;
  sectionId?: string;
  principalId?: string;
  operation: string;
  baseVersion?: string;
}
export type DocumentEventBatch =
  | { status: "events"; events: DocumentEvent[]; nextCursor: number }
  | { status: "gap"; cursor: number; action: "resync_document" };
export const DOCUMENT_EVENT_RETENTION = 256;
export const DOCUMENT_EVENT_BATCH_LIMIT = 64;
export const REALTIME_MAX_UNACKED = 64;
export const REALTIME_CONNECTION_TTL_MS = 5 * 60 * 1000;
interface RealtimeAttachment {
  principalId: string;
  acknowledgedCursor: number;
  sentCursor: number;
  expiresAt: number;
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
  /** Immutable document tenant. Missing legacy state migrates to `legacy`. */
  tenantId: TenantId;
  title: string;
  collaborators: string[];
  /** Authoritative role per collaborator. Legacy collaborators migrate to editor; the first becomes owner. */
  roles: Record<string, DocumentRole>;
  sections: SectionIndexEntry[];
  /** `{sectionId -> claim}` (KTD4/R7). Never read by `updateSectionContent`. */
  claims: Record<string, ClaimRecord>;
  /** `{agentId -> presence}` (KTD4/R9). */
  presence: Record<string, PresenceRecord>;
  eventCursor: number;
  events: DocumentEvent[];
  contentSequences: Record<string, number>;
}

/**
 * Exported so tests can seed/inspect persisted coordinator state directly
 * via the Workers-pool test harness's `runInDurableObject` (e.g. to
 * backdate `lastSeenAt` for the alarm-sweep disconnect test without a real
 * 10s wait). Not part of the RPC surface.
 */
export const STORAGE_KEY = "coordinator-state";

/** Disconnect threshold for presence (R9): a `lastSeenAt` older than this is stale. */
export const DISCONNECT_THRESHOLD_MS = 10_000;

/** Alarm sweep cadence -- comfortably under R9's 10s bound so staleness is caught in one sweep, not two (KTD4/Presence lifecycle). */
export const PRESENCE_SWEEP_INTERVAL_MS = 5_000;

function emptyState(): CoordinatorState {
  return {
    tenantId: LEGACY_TENANT_ID,
    title: "",
    collaborators: [],
    roles: {},
    sections: [],
    claims: {},
    presence: {},
    eventCursor: 0,
    events: [],
    contentSequences: {},
  };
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

export class InsufficientCapabilityError extends Error {
  constructor(capability: DocumentCapability) {
    super(`The caller does not have the required capability: ${capability}.`);
    this.name = "InsufficientCapabilityError";
  }
}

export class LastOwnerError extends Error {
  constructor() {
    super("The last owner cannot be removed or demoted; transfer ownership first.");
    this.name = "LastOwnerError";
  }
}

export class InvalidRoleAssignmentError extends Error {
  constructor() {
    super("Owner authority can only be granted through explicit ownership transfer.");
    this.name = "InvalidRoleAssignmentError";
  }
}

/** Thrown when a `sectionId` isn't present in the document's section index. */
export class SectionNotFoundError extends Error {
  constructor(sectionId: string) {
    super(`Section "${sectionId}" was not found in this document's section index.`);
    this.name = "SectionNotFoundError";
  }
}

/** Stable, non-mutating rejection when a document reaches its configured section budget. */
export class DocumentSectionLimitError extends Error {
  readonly code = "document_section_limit_exceeded";

  constructor(limit: number) {
    super(`This document cannot contain more than ${limit} sections.`);
    this.name = "DocumentSectionLimitError";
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
  /** Mirrors whether a sweep/expiry alarm is currently pending -- see `#scheduleNextAlarm`. */
  #alarmScheduled = false;
  /** Timestamp (ms) of the currently pending alarm, or `null` when none is scheduled. */
  #scheduledAlarmAt: number | null = null;
  #broadcastCursor = 0;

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
      this.#broadcastCursor = this.#state.eventCursor;
      let migrated = Boolean(stored && !stored.tenantId);
      if (stored && Object.keys(this.#state.roles).length === 0 && this.#state.collaborators.length > 0) {
        for (const collaborator of this.#state.collaborators) this.#state.roles[collaborator] = "editor";
        this.#state.roles[this.#state.collaborators[0]!] = "owner";
        migrated = true;
      }
      if (migrated) await ctx.storage.put(STORAGE_KEY, this.#state);
      this.#scheduledAlarmAt = alarm;
      this.#alarmScheduled = alarm !== null;
    });
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const principalId = request.headers.get("x-amethyst-principal-id") ?? "";
    const afterCursor = Number(new URL(request.url).searchParams.get("afterCursor") ?? 0);
    const state = await this.#getState();
    this.#assertCapability(state, principalId, "document:read");
    const oldest = state.events[0]?.cursor ?? state.eventCursor + 1;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [principalId]);
    if (
      !Number.isSafeInteger(afterCursor) ||
      afterCursor < 0 ||
      afterCursor < oldest - 1 ||
      afterCursor > state.eventCursor
    ) {
      server.send(JSON.stringify({ type: "gap", cursor: state.eventCursor, action: "resync_document" }));
      server.close(4008, "resync_document");
      return new Response(null, { status: 101, webSocket: client });
    }
    const replay = state.events.filter((event) => event.cursor > afterCursor);
    if (replay.length > REALTIME_MAX_UNACKED) {
      server.send(JSON.stringify({ type: "gap", cursor: state.eventCursor, action: "resync_document" }));
      server.close(4008, "resync_document");
      return new Response(null, { status: 101, webSocket: client });
    }
    const now = Date.now();
    const attachment: RealtimeAttachment = {
      principalId,
      acknowledgedCursor: afterCursor,
      sentCursor: replay.at(-1)?.cursor ?? afterCursor,
      expiresAt: now + REALTIME_CONNECTION_TTL_MS,
    };
    server.serializeAttachment(attachment);
    for (const event of replay) server.send(JSON.stringify({ type: "event", event }));
    const existingAlarm = await this.ctx.storage.getAlarm();
    if (
      existingAlarm !== null &&
      (this.#scheduledAlarmAt === null || existingAlarm < this.#scheduledAlarmAt)
    ) {
      this.#alarmScheduled = true;
      this.#scheduledAlarmAt = existingAlarm;
    }
    await this.#scheduleNextAlarm(Math.min(now + PRESENCE_SWEEP_INTERVAL_MS, attachment.expiresAt));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, message: ArrayBuffer | string): Promise<void> {
    const attachment = socket.deserializeAttachment() as RealtimeAttachment | null;
    if (!attachment) return;
    try {
      const parsed = JSON.parse(
        typeof message === "string" ? message : new TextDecoder().decode(message),
      ) as {
        type?: unknown;
        cursor?: unknown;
      };
      if (
        parsed.type !== "ack" ||
        !Number.isSafeInteger(parsed.cursor) ||
        Number(parsed.cursor) < attachment.acknowledgedCursor ||
        Number(parsed.cursor) > attachment.sentCursor
      ) {
        socket.close(4002, "invalid_ack");
        return;
      }
      attachment.acknowledgedCursor = Number(parsed.cursor);
      socket.serializeAttachment(attachment);
    } catch {
      socket.close(4002, "invalid_ack");
    }
  }

  override async webSocketClose(): Promise<void> {}

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.#closeSocket(socket, 1011, "realtime_error");
  }

  async closeRealtimeForPrincipal(principalId: string, reason = "access_revoked"): Promise<void> {
    this.#closePrincipalSockets(principalId, reason);
  }

  #closeSocket(socket: WebSocket, code: number, reason: string, payload?: Record<string, unknown>): void {
    if (payload !== undefined) {
      try {
        socket.send(JSON.stringify(payload));
      } catch {
        // The peer may already be gone; continue closing the socket.
      }
    }
    try {
      socket.close(code, reason);
    } catch {
      // The socket may already be closing or closed.
    }
  }

  #closePrincipalSockets(principalId: string, reason = "access_revoked"): void {
    for (const socket of this.ctx.getWebSockets(principalId)) {
      this.#closeSocket(socket, 4003, reason, {
        type: "close",
        reason,
        action: "reauthenticate",
      });
    }
  }

  async #getState(): Promise<CoordinatorState> {
    await this.#ready;
    // Always set once `#ready` resolves; the non-null assertion documents
    // that invariant rather than papering over a real possibility of `undefined`.
    return this.#state!;
  }

  async #persist(state: CoordinatorState): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEY, state);
    for (const event of state.events) {
      if (event.cursor > this.#broadcastCursor) {
        // Realtime delivery is a notification side effect, never part of the
        // authoritative mutation result. One broken client must not turn an
        // already-committed operation into an apparent failure or prevent the
        // broadcast cursor from advancing.
        this.#broadcastEvent(state, event);
      }
    }
    this.#broadcastCursor = state.eventCursor;
  }

  /** Throws `NotCollaboratorError` unless `callerAgentId` is on the collaborator list. */
  #assertCollaborator(state: CoordinatorState, callerAgentId: string): void {
    if (!state.collaborators.includes(callerAgentId)) {
      throw new NotCollaboratorError(callerAgentId);
    }
  }

  /**
   * Enforces collaborator membership and the required capability once at least
   * one collaborator exists on the document; while the collaborator list is
   * empty, the bootstrap call is permitted unconditionally.
   */
  #assertCollaboratorOrBootstrap(
    state: CoordinatorState,
    callerAgentId: string,
    capability: DocumentCapability,
  ): void {
    if (state.collaborators.length === 0) return;
    this.#assertCapability(state, callerAgentId, capability);
  }

  #ownerCount(state: CoordinatorState): number {
    return state.collaborators.filter((id) => state.roles[id] === "owner").length;
  }

  #releaseClaimsForAgent(
    state: CoordinatorState,
    agentId: string,
    actorId: string,
    emitEvents = true,
  ): boolean {
    let released = false;
    for (const [sectionId, claim] of Object.entries(state.claims)) {
      if (claim.agentId !== agentId) continue;
      delete state.claims[sectionId];
      released = true;
      if (emitEvents) {
        this.#appendEvent(state, {
          type: "claim",
          operation: "claim_released",
          actorId,
          sectionId,
        });
      }
    }
    return released;
  }

  #removeCollaboratorState(
    state: CoordinatorState,
    agentId: string,
    actorId: string,
    emitClaimEvents: boolean,
  ): void {
    state.collaborators = state.collaborators.filter((id) => id !== agentId);
    delete state.roles[agentId];
    delete state.presence[agentId];
    this.#releaseClaimsForAgent(state, agentId, actorId, emitClaimEvents);
  }

  #role(state: CoordinatorState, callerAgentId: string): DocumentRole {
    this.#assertCollaborator(state, callerAgentId);
    return state.roles[callerAgentId] ?? "editor";
  }

  #assertCapability(state: CoordinatorState, callerAgentId: string, capability: DocumentCapability): void {
    if (!roleHasCapability(this.#role(state, callerAgentId), capability)) {
      throw new InsufficientCapabilityError(capability);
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
   * Schedules the coordinator alarm for `targetAt` if no alarm is currently
   * pending, or pulls an existing alarm earlier if `targetAt` precedes it.
   * Deliberately does NOT push an already-scheduled alarm further out -- a
   * busy agent's traffic must not delay detection of a different stale agent
   * past R9's 10s bound or delay an earlier realtime WebSocket TTL expiry.
   *
   * Tracked via `#alarmScheduled`/`#scheduledAlarmAt` rather than reading
   * `ctx.storage.getAlarm()` on every hot-path call: this instance is the
   * sole writer of its own alarm, and both fields are hydrated from storage
   * once in the constructor after cold start or hibernation.
   */
  async #scheduleNextAlarm(targetAt: number): Promise<void> {
    if (this.#alarmScheduled && this.#scheduledAlarmAt !== null && this.#scheduledAlarmAt <= targetAt) {
      return;
    }
    await this.ctx.storage.setAlarm(targetAt);
    this.#alarmScheduled = true;
    this.#scheduledAlarmAt = targetAt;
  }

  /** Schedules the disconnect-sweep alarm (KTD4) if one isn't already pending sooner. */
  async #ensureAlarmScheduled(): Promise<void> {
    await this.#scheduleNextAlarm(Date.now() + PRESENCE_SWEEP_INTERVAL_MS);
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
    const wasConnected = state.presence[callerAgentId]?.status === "connected";
    this.#touchPresence(state, callerAgentId, sectionId);
    if (!wasConnected) {
      this.#appendEvent(state, { type: "presence", operation: "connected", actorId: callerAgentId });
    }
    await this.#persist(state);
    await this.#ensureAlarmScheduled();
  }

  #appendEvent(state: CoordinatorState, event: Omit<DocumentEvent, "cursor" | "occurredAt">): void {
    const published: DocumentEvent = {
      ...event,
      cursor: state.eventCursor + 1,
      occurredAt: Date.now(),
    };
    state.eventCursor = published.cursor;
    state.events.push(published);
    if (state.events.length > DOCUMENT_EVENT_RETENTION) {
      state.events.splice(0, state.events.length - DOCUMENT_EVENT_RETENTION);
    }
  }

  #broadcastEvent(state: CoordinatorState, event: DocumentEvent): void {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const attachment = socket.deserializeAttachment() as RealtimeAttachment | null;
        if (!attachment) continue;
        // Never deliver post-revocation frames (e.g., claim_released,
        // collaborator_removed, browser_grant_compensated) to a principal
        // that is no longer a collaborator on this document.
        if (!state.collaborators.includes(attachment.principalId)) continue;
        if (event.cursor - attachment.acknowledgedCursor > REALTIME_MAX_UNACKED) {
          this.#closeSocket(socket, 4009, "resync_document", {
            type: "close",
            reason: "slow_consumer",
            action: "resync_document",
          });
          continue;
        }
        socket.send(JSON.stringify({ type: "event", event }));
        attachment.sentCursor = event.cursor;
        socket.serializeAttachment(attachment);
      } catch {
        // The mutation is already durable. Drop only the failed subscriber;
        // reconnect/replay supplies its deterministic recovery path.
        this.#closeSocket(socket, 1011, "delivery_failed");
      }
    }
  }

  /**
   * Adds `agentId` to the document's collaborator list (the data model half
   * of KTD9; how identities are authenticated/minted is U7's MCP-layer
   * concern). Bootstraps: a document with no collaborators yet has nobody to
   * check `callerAgentId` against, so the first call seeds the list
   * unconditionally; once at least one collaborator exists, only an
   * existing owner may add or change roles.
   */
  async addCollaborator(
    agentId: string,
    callerAgentId: string,
    role: DocumentRole = "editor",
  ): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaboratorOrBootstrap(state, callerAgentId, "document:administer");
    if (state.collaborators.length > 0 && role === "owner") {
      throw new InvalidRoleAssignmentError();
    }
    if (!state.collaborators.includes(agentId)) {
      state.collaborators.push(agentId);
      state.roles[agentId] = state.collaborators.length === 1 ? "owner" : role;
      this.#appendEvent(state, {
        type: "membership",
        operation: "collaborator_added",
        actorId: callerAgentId,
        principalId: agentId,
      });
      await this.#persist(state);
    } else if (state.roles[agentId] !== role && agentId !== callerAgentId) {
      if (state.roles[agentId] === "owner" && this.#ownerCount(state) === 1) {
        throw new LastOwnerError();
      }
      state.roles[agentId] = role;
      this.#appendEvent(state, {
        type: "membership",
        operation: "role_changed",
        actorId: callerAgentId,
        principalId: agentId,
      });
      await this.#persist(state);
    }
  }

  /** Idempotent create/replay primitive. No other operation can bootstrap owner authority. */
  async initializeDocument(
    title: string,
    ownerAgentId: string,
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<void> {
    const state = await this.#getState();
    if (state.collaborators.length === 0) {
      state.tenantId = tenantId;
      state.title = title;
      state.collaborators = [ownerAgentId];
      state.roles = { [ownerAgentId]: "owner" };
      await this.#persist(state);
      return;
    }
    if (state.title !== title) {
      throw new Error("Document creation operation conflicts with existing coordinator state.");
    }
    if (state.tenantId !== tenantId) {
      throw new Error("Document creation operation conflicts with existing tenant authority.");
    }
  }

  async getTenantId(): Promise<TenantId> {
    return (await this.#getState()).tenantId;
  }

  /** Operator-plane existence proof; unlike the registry projection, this is authoritative. */
  async hasDocumentAuthority(): Promise<boolean> {
    return (await this.#getState()).collaborators.length > 0;
  }

  /** Current durable document event revision for telemetry corroboration. */
  async getEventCursor(callerAgentId: string): Promise<number> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "document:read");
    return state.eventCursor;
  }

  async getRole(callerAgentId: string): Promise<DocumentRole> {
    const state = await this.#getState();
    return this.#role(state, callerAgentId);
  }

  async removeCollaborator(agentId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "document:administer");
    if (!state.collaborators.includes(agentId)) return;
    if (state.roles[agentId] === "owner" && this.#ownerCount(state) === 1) {
      throw new LastOwnerError();
    }
    this.#removeCollaboratorState(state, agentId, callerAgentId, true);
    this.#appendEvent(state, {
      type: "membership",
      operation: "collaborator_removed",
      actorId: callerAgentId,
      principalId: agentId,
    });
    await this.#persist(state);
    this.#closePrincipalSockets(agentId);
  }

  /** Internal, narrowly-scoped rollback for failed browser invite exchange. */
  async compensateBrowserGrant(agentId: string): Promise<void> {
    if (!agentId.startsWith("browser:")) throw new Error("Only browser principals can be compensated.");
    const state = await this.#getState();
    if (!state.collaborators.includes(agentId)) return;
    if (state.roles[agentId] === "owner") throw new Error("Browser owners cannot be compensated.");
    this.#removeCollaboratorState(state, agentId, "system", false);
    this.#appendEvent(state, {
      type: "membership",
      operation: "browser_grant_compensated",
      actorId: "system",
      principalId: agentId,
    });
    await this.#persist(state);
    this.#closePrincipalSockets(agentId, "grant_compensated");
  }

  async transferOwnership(newOwnerAgentId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "document:administer");
    this.#assertCollaborator(state, newOwnerAgentId);
    for (const collaborator of state.collaborators) {
      if (state.roles[collaborator] === "owner") {
        state.roles[collaborator] = "editor";
      }
    }
    state.roles[newOwnerAgentId] = "owner";
    this.#appendEvent(state, {
      type: "membership",
      operation: "ownership_transferred",
      actorId: callerAgentId,
      principalId: newOwnerAgentId,
    });
    await this.#persist(state);
  }

  /** Sets the document's title. Same bootstrap rule as `addCollaborator`. */
  async setTitle(title: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCollaboratorOrBootstrap(state, callerAgentId, "document:edit");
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
    this.#assertCapability(state, callerAgentId, "section:administer");
    const sectionLimit = Number(this.env.MAX_DOCUMENT_SECTIONS);
    if (state.sections.length >= sectionLimit) {
      throw new DocumentSectionLimitError(sectionLimit);
    }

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

    this.#appendEvent(state, {
      type: "structure",
      operation: "section_created",
      actorId: callerAgentId,
      sectionId: entry.sectionId,
    });

    await this.#persist(state);
    return entry;
  }

  /** Removes a section from the index (R2). Does not delete the SectionDO's own durable storage. */
  async deleteSection(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "section:administer");
    this.#assertSectionExists(state, sectionId);

    state.sections = state.sections.filter((entry) => entry.sectionId !== sectionId);
    delete state.claims[sectionId];
    this.#appendEvent(state, {
      type: "structure",
      operation: "section_deleted",
      actorId: callerAgentId,
      sectionId,
    });
    await this.#persist(state);
  }

  /**
   * Returns section IDs and titles only -- NEVER content (R6). Does not
   * touch any SectionDO: the index is entirely local, structured DO storage.
   */
  async listSections(callerAgentId: string): Promise<SectionListEntry[]> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "section:read");
    return state.sections.map(({ sectionId, title }) => ({ sectionId, title }));
  }

  /** Document title, section count, and collaborator list -- never section content (R6). */
  async getMetadata(callerAgentId: string): Promise<DocumentMetadataSnapshot> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "document:read");
    return {
      title: state.title,
      sectionCount: state.sections.length,
      collaborators: [...state.collaborators],
    };
  }

  /**
   * Captures every section in coordinator order and proves that no section
   * changed during assembly. The revision content-addresses the projection
   * format, title, ordered section-version manifest, and rendered Markdown so
   * clients can identify and cache the exact representation without depending
   * on CRDT internals.
   */
  async getMarkdownProjection(callerAgentId: string): Promise<MarkdownProjection> {
    const initialState = await this.#getState();
    this.#assertCapability(initialState, callerAgentId, "document:read");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      // A failed consistency check retries from a fresh coordinator capture;
      // reusing the first order/title would make a settled reorder fail all
      // three attempts even though a coherent newer projection is available.
      const capturedState = await this.ctx.storage.get<CoordinatorState>(STORAGE_KEY);
      if (!capturedState) throw new ProjectionChangedError();
      this.#assertCapability(capturedState, callerAgentId, "document:read");
      const capturedTitle = capturedState.title;
      const orderedSections = capturedState.sections.map(({ sectionId, title }) => ({ sectionId, title }));
      const snapshots = await Promise.all(
        orderedSections.map(async ({ sectionId, title }) => {
          const stub = this.env.SECTION_DO.getByName(sectionDoName(this.#docId(), sectionId));
          return { sectionId, title, snapshot: await stub.readMarkdown() };
        }),
      );
      const manifest = snapshots.map(({ sectionId, title, snapshot }) => ({
        sectionId,
        title,
        baseVersion: snapshot.baseVersion,
      }));
      const markdown = snapshots
        .map(({ title, snapshot }) => {
          const heading = title.replace(/[\r\n]+/g, " ").trim();
          const body = snapshot.markdown.trimEnd();
          return body.length > 0 ? `## ${heading}\n\n${body}` : `## ${heading}`;
        })
        .join("\n\n");
      const revisionInput = new TextEncoder().encode(
        JSON.stringify({ projectionFormat: "markdown-v1", title: capturedTitle, manifest, markdown }),
      );
      const digest = await crypto.subtle.digest("SHA-256", revisionInput);
      // This is the final await before returning. Validate both child
      // versions and coordinator structure afterward so neither a section
      // edit nor a concurrent reorder/title edit can create a mixed view.
      const stillCurrent = await Promise.all(
        snapshots.map(async ({ sectionId, snapshot }) => {
          const current = await this.env.SECTION_DO.getByName(
            sectionDoName(this.#docId(), sectionId),
          ).readMarkdown();
          return current.baseVersion === snapshot.baseVersion;
        }),
      );
      const persistedState = await this.ctx.storage.get<CoordinatorState>(STORAGE_KEY);
      if (!persistedState) throw new ProjectionChangedError();
      // Authorization is time-sensitive too: collaborator removal while the
      // child reads are in flight must fail closed before content leaves.
      this.#assertCapability(persistedState, callerAgentId, "document:read");
      const structureStillCurrent =
        persistedState.title === capturedTitle &&
        persistedState.sections.length === orderedSections.length &&
        persistedState.sections.every(
          (entry, index) =>
            entry.sectionId === orderedSections[index]?.sectionId &&
            entry.title === orderedSections[index]?.title,
        );
      if (!stillCurrent.every(Boolean) || !structureStillCurrent) continue;
      return { revision: `rev_${bytesToBase64Url(new Uint8Array(digest))}`, markdown, manifest };
    }

    throw new ProjectionChangedError();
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

  /** Authorizes a section read and proves section existence before any SectionDO lookup. */
  async assertSectionReadable(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "section:read");
    this.#assertSectionExists(state, sectionId);
  }

  /**
   * Proxies to the target SectionDO's `readMarkdown()`, but ONLY after
   * verifying `callerAgentId` is a collaborator -- a SectionDO is never
   * reachable except through this coordinator's routing, so this check is
   * the single enforcement point for R15/KTD9.
   */
  async getSectionContent(sectionId: string, callerAgentId: string): Promise<SectionSnapshot> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "section:read");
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
    requestId?: string,
  ): Promise<SectionUpdateResult> {
    return observeOperation(
      requestId,
      "coordinator",
      "section.update",
      async () => {
        const state = await this.#getState();
        this.#assertCapability(state, callerAgentId, "section:edit");
        this.#assertSectionExists(state, sectionId);

        const stub = this.env.SECTION_DO.getByName(sectionDoName(this.#docId(), sectionId));
        const snapshot = await stub.updateMarkdown(
          newMarkdown,
          baseVersion,
          {
            docId: this.#docId(),
            sectionId,
            actorId: callerAgentId,
          },
          requestId,
        );

        await this.#recordActivity(state, callerAgentId, sectionId);

        return snapshot;
      },
      (result) => (result.status === "conflict" ? "conflict" : "success"),
    );
  }

  /** Idempotent SectionDO outbox consumer; this DO remains the sole global cursor allocator. */
  async publishSectionContentEvent(event: {
    sequence: number;
    docId: string;
    sectionId: string;
    actorId: string;
    baseVersion: string;
  }): Promise<void> {
    if (event.docId !== this.#docId()) throw new Error("Content event routed to the wrong document.");
    const state = await this.#getState();
    const previous = state.contentSequences[event.sectionId] ?? 0;
    if (event.sequence <= previous) return;
    // This is the terminal recovery path for an exhausted or corrupted
    // outbox head. It may intentionally jump a missing private sequence;
    // the public resync event below is what prevents silent client drift.
    state.contentSequences[event.sectionId] = event.sequence;
    if (!state.sections.some((section) => section.sectionId === event.sectionId)) {
      await this.#persist(state);
      return;
    }
    this.#appendEvent(state, {
      type: "content",
      operation: "section_updated",
      actorId: event.actorId,
      sectionId: event.sectionId,
      baseVersion: event.baseVersion,
    });
    await this.#persist(state);
  }

  async discardSectionContentEvent(event: {
    sequence: number;
    docId: string;
    sectionId: string;
    actorId: string;
  }): Promise<void> {
    if (event.docId !== this.#docId()) throw new Error("Content event routed to the wrong document.");
    const state = await this.#getState();
    const previous = state.contentSequences[event.sectionId] ?? 0;
    if (event.sequence <= previous) return;
    if (event.sequence !== previous + 1) throw new Error("Content event sequence gap.");
    state.contentSequences[event.sectionId] = event.sequence;
    // Exhausted outbox delivery must still advance the public cursor and
    // force a bounded refetch. Advancing only the private high-water mark
    // would make the committed content change permanently invisible to
    // subscribers.
    if (state.sections.some((section) => section.sectionId === event.sectionId)) {
      this.#appendEvent(state, {
        type: "content",
        operation: "section_resync_required",
        actorId: event.actorId,
        sectionId: event.sectionId,
      });
    }
    await this.#persist(state);
  }

  /**
   * Advisory claim on a section (R7). Overwrites any prior claim
   * unconditionally, without rejection -- claims are a signal, not a
   * mutex, so there is nothing to conflict with. Never consulted by
   * `updateSectionContent`.
   */
  async claimSection(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "coordination:participate");
    this.#assertSectionExists(state, sectionId);

    state.claims[sectionId] = { agentId: callerAgentId, claimedAt: Date.now() };
    this.#appendEvent(state, {
      type: "claim",
      operation: "claim_acquired",
      actorId: callerAgentId,
      sectionId,
    });
    await this.#recordActivity(state, callerAgentId, sectionId);
  }

  /**
   * Releases the claim on a section, if any (R7). A no-op, not an error,
   * when the section currently has no claim -- releasing is idempotent.
   */
  async releaseSection(sectionId: string, callerAgentId: string): Promise<void> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "coordination:participate");
    this.#assertSectionExists(state, sectionId);

    if (state.claims[sectionId]?.agentId === callerAgentId) {
      delete state.claims[sectionId];
      this.#appendEvent(state, {
        type: "claim",
        operation: "claim_released",
        actorId: callerAgentId,
        sectionId,
      });
      await this.#persist(state);
    }
  }

  /**
   * Current claim state across every claimed section in the document
   * (R8). Unclaimed sections simply don't appear -- this is not a full
   * per-section map padded with nulls.
   */
  async readClaims(callerAgentId: string): Promise<SectionClaim[]> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "coordination:participate");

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
    this.#assertCapability(state, callerAgentId, "coordination:participate");

    await this.#recordActivity(state, callerAgentId);
  }

  /**
   * Document-wide presence/awareness: who's connected and what section
   * each is currently focused on (R9).
   */
  async getAwarenessState(callerAgentId: string): Promise<PresenceSnapshot[]> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "coordination:participate");

    return Object.entries(state.presence).map(([agentId, presence]) => ({
      agentId,
      ...presence,
    }));
  }

  async readDocumentEvents(afterCursor: number, callerAgentId: string): Promise<DocumentEventBatch> {
    const state = await this.#getState();
    this.#assertCapability(state, callerAgentId, "document:read");
    const oldest = state.events[0]?.cursor ?? state.eventCursor + 1;
    if (afterCursor < oldest - 1 || afterCursor > state.eventCursor) {
      return { status: "gap", cursor: state.eventCursor, action: "resync_document" };
    }
    const events = state.events
      .filter((event) => event.cursor > afterCursor)
      .slice(0, DOCUMENT_EVENT_BATCH_LIMIT);
    return {
      status: "events",
      events: structuredClone(events),
      nextCursor: events.at(-1)?.cursor ?? afterCursor,
    };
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
    // The DO runtime has consumed the alarm that triggered this invocation.
    this.#alarmScheduled = false;
    this.#scheduledAlarmAt = null;

    const now = Date.now();
    let earliestSocketExpiry: number | undefined;
    const realtimeDisabled = this.env.REALTIME_ENABLED === "false";
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as RealtimeAttachment | null;
      if (realtimeDisabled || !attachment || attachment.expiresAt <= now) {
        this.#closeSocket(
          socket,
          realtimeDisabled ? 4010 : 4001,
          realtimeDisabled ? "realtime_disabled" : "expired",
          {
            type: "close",
            reason: realtimeDisabled ? "realtime_disabled" : "connection_expired",
            action: "reconnect",
          },
        );
      } else if (earliestSocketExpiry === undefined || attachment.expiresAt < earliestSocketExpiry) {
        earliestSocketExpiry = attachment.expiresAt;
      }
    }

    let anyStillConnected = false;
    let changed = false;

    for (const [agentId, presence] of Object.entries(state.presence)) {
      if (presence.status !== "connected") continue;
      if (now - presence.lastSeenAt > DISCONNECT_THRESHOLD_MS) {
        presence.status = "disconnected";
        this.#appendEvent(state, { type: "presence", operation: "disconnected", actorId: agentId });
        this.#releaseClaimsForAgent(state, agentId, agentId);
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

    const nextSweepAt = Date.now() + PRESENCE_SWEEP_INTERVAL_MS;
    const nextPresenceSweepAt = anyStillConnected ? nextSweepAt : undefined;
    const nextRealtimeCheckAt =
      earliestSocketExpiry !== undefined ? Math.min(nextSweepAt, earliestSocketExpiry) : undefined;
    const nextAlarmAt =
      nextPresenceSweepAt !== undefined && nextRealtimeCheckAt !== undefined
        ? Math.min(nextPresenceSweepAt, nextRealtimeCheckAt)
        : (nextPresenceSweepAt ?? nextRealtimeCheckAt);

    if (nextAlarmAt !== undefined) {
      await this.#scheduleNextAlarm(nextAlarmAt);
    }
  }
}
