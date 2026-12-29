import { DurableObject } from "cloudflare:workers";
import {
  applyMarkdown,
  compactSectionDoc,
  createSectionDoc,
  decodeSectionDoc,
  diffAgainstMarkdown,
  diffSince as diffSinceSection,
  encodeSectionDoc,
  getBaseVersion,
  MarkdownConflictError,
  renderMarkdown,
  type SectionDoc,
} from "../crdt/section-doc.ts";
import { type BaseVersion, isAtLeastAsRecentAs } from "../crdt/state-vector.ts";
import { logReconciliationLifecycle, observeOperation } from "../observability.ts";
import { base64ToBytes, bytesToBase64 } from "../shared/base64.ts";
import type { Env } from "../types.ts";

/**
 * The DO storage key the section's full encoded Yjs state is persisted
 * under. Exported (matching `document-coordinator-do.ts`'s `STORAGE_KEY`
 * convention) so tests can inspect the persisted blob's size directly via
 * the Workers-pool test harness's `runInDurableObject` -- e.g. to verify
 * `alarm()`'s compaction actually shrinks storage. Not part of the RPC
 * surface.
 */
export const STORAGE_KEY = "ydoc-state";

/**
 * The DO storage key the section's current compaction retention floor is
 * persisted under (KTD6/U8) -- see the class doc comment's "Persistence
 * hardening" section for the full design. `undefined`/absent means no
 * compaction has run yet, so every `baseVersion` since doc creation is still
 * valid. Exported for test harness inspection, matching `STORAGE_KEY`.
 */
export const RETENTION_FLOOR_KEY = "retention-floor";

/**
 * The DO storage key a checkpoint snapshot, captured at the END of one
 * compaction alarm tick, is persisted under -- to be PROMOTED into the
 * active retention floor (and used as that tick's compaction boundary) at
 * the NEXT tick. This one-tick delay is what gives every `baseVersion` a
 * guaranteed minimum retention window (see `RETENTION_WINDOW_MS`'s doc
 * comment). Exported for test harness inspection.
 */
export const PENDING_CHECKPOINT_KEY = "pending-compaction-checkpoint";
export const CONTENT_OUTBOX_KEY = "content-event-outbox";
export const CONTENT_SEQUENCE_KEY = "content-event-sequence";
const CONTENT_DEAD_LETTER_KEY = "content-event-dead-letters";
export const COMPACTION_DUE_KEY = "compaction-due-at";
const CONTENT_OUTBOX_LIMIT = 256;
const CONTENT_MAX_ATTEMPTS = 8;
const CONTENT_RETENTION_MS = 60 * 60 * 1000;

interface PendingContentEvent {
  sequence: number;
  docId: string;
  sectionId: string;
  actorId: string;
  baseVersion: string;
  createdAt?: number;
  attempts?: number;
  nextAttemptAt?: number;
}

/**
 * Compaction cadence AND the guaranteed minimum retention window for any
 * `baseVersion` (KTD6/U8).
 *
 * Design: the alarm fires every `RETENTION_WINDOW_MS` and (1) promotes the
 * checkpoint captured at the PREVIOUS tick into the active retention floor,
 * physically compacting (`compactSectionDoc`) everything older than it, then
 * (2) captures a fresh checkpoint to be promoted at the NEXT tick. This
 * one-tick delay (rather than compacting up to "now" on every tick) is
 * load-bearing: with ticks at T0, T1=T0+W, T2=T1+W, ..., a `baseVersion`
 * captured at any time `t` in `[Tk, Tk+1)` dominates checkpoint `Tk` (state
 * vectors only grow over a single doc's history), so it survives being
 * rejected until the floor advances past what it dominates -- which first
 * happens at tick `Tk+2` (when the floor advances from checkpoint `Tk` to
 * checkpoint `Tk+1`, which a `t < Tk+1` capture does not necessarily
 * dominate). That gives a retention duration of `Tk+2 - t`, which ranges
 * from `W` (worst case, `t` just before `Tk+1`) to just under `2*W` (best
 * case, `t` just after `Tk`) -- i.e. EVERY `baseVersion`, regardless of when
 * in the cycle it was captured, is guaranteed valid for at least `W`.
 *
 * R4 requires surviving "at least 5 minutes offline" with margin. At 30
 * minutes, `W` is 6x that floor, comfortably covering clock drift, slow
 * reconnect/retry logic, and a graceful buffer before an agent's edit is
 * ever rejected as stale -- while still bounding accumulated tombstone
 * history to a small, fixed multiple of 30 minutes' worth of edits (not the
 * "days to weeks" of unbounded growth R13 flags), independent of how long
 * the document has existed.
 */
export const RETENTION_WINDOW_MS = 30 * 60 * 1000;

/**
 * Thrown by `updateMarkdown`/`diffSince` when the caller's `baseVersion`
 * predates the section's current compaction retention floor (KTD6/U8).
 *
 * Chosen over silently clamping to the oldest still-retained version: this
 * merge's whole correctness property (KTD3) rests on diffing against
 * EXACTLY the version the calling agent actually read -- clamping would
 * silently rebase the agent's diff onto a version it never saw, which can
 * misrepresent the agent's intent (e.g. an edit meant to *replace* content
 * the agent still believes is present could be computed against a
 * different, already-changed base and produce a nonsensical merge). A
 * clean, explicit error that tells the agent to re-read and retry is a
 * trivial, safe recovery path for what should be a rare edge case in
 * practice, given `RETENTION_WINDOW_MS`'s margin over R4's 5-minute bound.
 */
export class BaseVersionTooStaleError extends Error {
  constructor() {
    super(
      "This section's baseVersion is older than the retention window and can no longer be reconstructed. " +
        "Re-read the section (read_section) and retry with its current baseVersion.",
    );
    this.name = "BaseVersionTooStaleError";
  }
}

/** Stable, non-mutating rejection for Markdown beyond the configured UTF-8 budget. */
export class SectionSizeLimitError extends Error {
  readonly code = "section_size_limit_exceeded";

  constructor(limit: number) {
    super(`Section Markdown cannot exceed ${limit} UTF-8 bytes.`);
    this.name = "SectionSizeLimitError";
  }
}

/**
 * Encode a `BaseVersion` (an opaque `Uint8Array` token per KTD3) as a
 * transport-friendly base64 string. This is the only place outside crdt/
 * that touches the token's bytes, and only to change encoding -- callers of
 * this DO must still treat the string as opaque.
 */
function encodeBaseVersion(version: BaseVersion): string {
  return bytesToBase64(version);
}

function decodeBaseVersion(token: string): BaseVersion {
  return base64ToBytes(token);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** The shape returned by `readMarkdown`/`updateMarkdown`. */
export interface SectionSnapshot {
  markdown: string;
  /** Opaque cursor token (base64) -- echo back verbatim on the next write. */
  baseVersion: string;
}

/** A successful update or an explicit, non-mutating conflict recovery result. */
export type SectionUpdateResult =
  | (SectionSnapshot & { status: "applied" })
  | (SectionSnapshot & {
      status: "conflict";
      code: "overlapping_changes";
      recovery: "re_read_and_retry";
      message: string;
    });

/**
 * One change-awareness broadcast message (U6/R10/R11), sent to every
 * currently-open WebSocket connection after a successful `updateMarkdown`.
 * `diff` is the same markdown-level unified diff `diffSince` returns (KTD5),
 * scoped to exactly this update (i.e. since the section's immediately
 * preceding version, not necessarily the recipient's own last-read version).
 */
export interface ChangeNotification {
  /** The section's new `baseVersion` after this update. */
  baseVersion: string;
  /** Markdown-level unified diff of this update only. */
  diff: string;
}

/**
 * Hosts a single document section's Yjs-backed ProseMirror doc (U3 / KTD3 /
 * KTD6).
 *
 * The in-memory `SectionDoc` is hydrated from Durable Object storage lazily,
 * inside `blockConcurrencyWhile` in the constructor, so it completes before
 * any RPC method runs -- this covers both cold starts and post-hibernation
 * wake-ups (the DO runtime re-runs the constructor in both cases).
 *
 * Persistence: the full encoded Yjs state (`encodeSectionDoc`, i.e.
 * `Y.encodeStateAsUpdate`) is written to a single storage key after every
 * successful `updateMarkdown` (U3). KTD6's bounded-growth compaction (U8)
 * runs on a separate cadence, driven by the Durable Objects Alarms API: see
 * `RETENTION_WINDOW_MS`'s doc comment for the full retention-window design,
 * and `alarm()` for the compaction routine itself. Compaction and
 * `updateMarkdown` are never concurrent WITHIN one instance -- this class
 * relies explicitly on the Durable Objects runtime's guarantee that a
 * single instance processes one request (RPC call or alarm invocation) to
 * completion before starting the next, so there is no window in which
 * `alarm()` could swap out `#section` out from under an in-flight
 * `updateMarkdown` (or vice versa). No additional locking is implemented
 * because none is needed under that guarantee -- `document-coordinator-do.ts`'s
 * presence-sweep alarm relies on the same guarantee for its own
 * read-modify-write storage access.
 *
 * Any `baseVersion` older than the current retention floor is rejected with
 * `BaseVersionTooStaleError` (see that class's doc comment for why rejection
 * was chosen over silently clamping to the oldest retained version) rather
 * than risking a silently-incomplete reconstruction.
 *
 * U6 adds a narrow, ONE-WAY server-push WebSocket channel: `fetch` accepts a
 * WebSocket upgrade and, on every successful `updateMarkdown`, broadcasts a
 * `ChangeNotification` to every currently-open connection. This is NOT the
 * "future live-editing WebSocket path" that's out of scope everywhere else
 * in the plan -- there is no client-to-server sync logic here, and this DO
 * is still only ever reachable for RPC purposes via the coordinator's
 * routing (KTD9); the WebSocket path is reachable directly (matching the
 * plan's "a future frontend attaches to a SectionDO's WebSocket path through
 * the same coordinator-enforced check" note), so `src/mcp/tools/change-awareness.ts`
 * performs the collaborator check itself before ever calling `fetch` here.
 *
 * Uses the WebSocket Hibernation API (`this.ctx.acceptWebSocket`/
 * `this.ctx.getWebSockets()`) rather than a plain `server.accept()`: it's no
 * more code for this narrow broadcast-only use case, and it means open
 * connections are tracked by the runtime itself (surviving eviction) rather
 * than requiring a separate in-memory `Set<WebSocket>` that a
 * `blockConcurrencyWhile` hydration cycle would otherwise need to
 * reconstruct.
 */
export class SectionDurableObject extends DurableObject<Env> {
  #section: SectionDoc | undefined;
  /** The section's current compaction retention floor (KTD6/U8); `undefined` until the first compaction ever runs. */
  #retentionFloor: BaseVersion | undefined;
  #contentOutbox: PendingContentEvent[] = [];
  #contentSequence = 0;
  #compactionDueAt = Date.now() + RETENTION_WINDOW_MS;
  #ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Blocks all RPC methods (they're invoked after the constructor returns)
    // until hydration completes, per the Durable Objects blockConcurrencyWhile
    // pattern for lazy/blocking hydration.
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      // Independent keys, no data dependency between them -- read together
      // rather than sequentially, since this blocks every RPC method on a
      // cold start/hibernation wake.
      const [stored, retentionFloor, contentOutbox, contentSequence, compactionDueAt] = await Promise.all([
        ctx.storage.get<Uint8Array>(STORAGE_KEY),
        ctx.storage.get<BaseVersion>(RETENTION_FLOOR_KEY),
        ctx.storage.get<PendingContentEvent[]>(CONTENT_OUTBOX_KEY),
        ctx.storage.get<number>(CONTENT_SEQUENCE_KEY),
        ctx.storage.get<number>(COMPACTION_DUE_KEY),
      ]);
      this.#section = stored ? decodeSectionDoc(stored) : createSectionDoc("");
      this.#retentionFloor = retentionFloor;
      this.#contentOutbox = contentOutbox ?? [];
      this.#contentSequence = contentSequence ?? 0;
      this.#compactionDueAt = compactionDueAt ?? Date.now() + RETENTION_WINDOW_MS;
      if (compactionDueAt === undefined) await ctx.storage.put(COMPACTION_DUE_KEY, this.#compactionDueAt);
      await this.#ensureCompactionAlarmScheduled();
    });
  }

  async #getSection(): Promise<SectionDoc> {
    await this.#ready;
    // Always set once `#ready` resolves; the non-null assertion documents
    // that invariant rather than papering over a real possibility of `undefined`.
    return this.#section!;
  }

  async #persist(section: SectionDoc): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEY, encodeSectionDoc(section));
  }

  /** Earliest timestamp at which the next alarm needs to fire (compaction or outbox retry). */
  #nextAlarmTime(): number {
    const head = this.#contentOutbox[0];
    const retryAt = head ? (head.nextAttemptAt ?? Date.now()) : undefined;
    return retryAt !== undefined ? Math.min(this.#compactionDueAt, retryAt) : this.#compactionDueAt;
  }

  async #scheduleNextAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(this.#nextAlarmTime());
  }

  /**
   * Schedules the compaction/outbox alarm (KTD6/U8) if none is pending or if
   * an earlier deadline (persisted `#compactionDueAt` or pending outbox retry)
   * precedes the stored alarm. Called on every hydration (cold start /
   * hibernation wake) so a section restored after eviction or from pre-U8
   * storage preserves its compaction cadence and outbox retry deadlines.
   * Unlike `document-coordinator-do.ts`'s presence sweep, this alarm always
   * reschedules itself indefinitely (see `alarm()`) rather than lapsing when
   * the section goes quiet.
   */
  async #ensureCompactionAlarmScheduled(): Promise<void> {
    const desired = this.#nextAlarmTime();
    const current = await this.ctx.storage.getAlarm();
    if (current === null || desired < current) {
      await this.ctx.storage.setAlarm(desired);
    }
  }

  /**
   * Throws `BaseVersionTooStaleError` if `baseVersion` predates the current
   * retention floor (KTD6/U8). A no-op until the first compaction has ever
   * run (`#retentionFloor` is `undefined`), since nothing has been
   * compacted away yet -- every version since doc creation is still valid.
   */
  #assertBaseVersionFresh(baseVersion: BaseVersion): void {
    if (this.#retentionFloor === undefined) return;
    if (!isAtLeastAsRecentAs(baseVersion, this.#retentionFloor)) {
      throw new BaseVersionTooStaleError();
    }
  }

  /** Returns the section's current content and version. */
  async readMarkdown(): Promise<SectionSnapshot> {
    const section = await this.#getSection();
    return {
      markdown: renderMarkdown(section),
      baseVersion: encodeBaseVersion(getBaseVersion(section)),
    };
  }

  /**
   * Merges `newMarkdown` (as diffed against `baseVersion`, per KTD3) into the
   * live document, persists the result, broadcasts a change notification
   * (U6/R10) to any open WebSocket subscribers, and returns the new
   * snapshot.
   */
  async updateMarkdown(
    newMarkdown: string,
    baseVersion: string,
    publication?: { docId: string; sectionId: string; actorId: string },
    requestId?: string,
  ): Promise<SectionUpdateResult> {
    return observeOperation(
      requestId,
      "section",
      "section.update",
      () => this.#updateMarkdown(newMarkdown, baseVersion, publication),
      (result) => (result.status === "conflict" ? "conflict" : "success"),
    );
  }

  async #updateMarkdown(
    newMarkdown: string,
    baseVersion: string,
    publication?: { docId: string; sectionId: string; actorId: string },
  ): Promise<SectionUpdateResult> {
    const sectionLimit = Number(this.env.MAX_SECTION_BYTES);
    if (new TextEncoder().encode(newMarkdown).byteLength > sectionLimit) {
      throw new SectionSizeLimitError(sectionLimit);
    }
    const section = await this.#getSection();
    // Reject before applyMarkdown mutates the in-memory Y.Doc. Otherwise a
    // full publication queue could expose an edit that was never persisted
    // and then accidentally commit it with a later write. Hydration must
    // complete first so a cold instance sees the durable queue length.
    if (publication && this.#contentOutbox.length >= CONTENT_OUTBOX_LIMIT) {
      throw new Error("Content publication queue is temporarily full.");
    }
    const decodedBaseVersion = decodeBaseVersion(baseVersion);
    this.#assertBaseVersionFresh(decodedBaseVersion);

    // Captured BEFORE applying this write, so the broadcast diff (below)
    // covers exactly this update -- not the (possibly much staler) version
    // the caller itself last read.
    const previousVersion = getBaseVersion(section);

    // `applyMarkdown` already renders the merged doc and captures its new
    // version as part of computing the merge -- reused directly below
    // instead of re-deriving both from `section` a second time.
    let result: ReturnType<typeof applyMarkdown>;
    try {
      result = applyMarkdown(section, decodedBaseVersion, newMarkdown);
    } catch (error) {
      if (error instanceof MarkdownConflictError) {
        return {
          status: "conflict",
          markdown: error.currentMarkdown,
          baseVersion: encodeBaseVersion(error.currentBaseVersion),
          code: error.code,
          recovery: error.recovery,
          message: error.message,
        };
      }
      throw error;
    }
    const snapshot: SectionSnapshot = {
      markdown: result.markdown,
      baseVersion: encodeBaseVersion(result.baseVersion),
    };
    if (publication) {
      this.#contentSequence += 1;
      const now = Date.now();
      this.#contentOutbox.push({
        ...publication,
        sequence: this.#contentSequence,
        baseVersion: snapshot.baseVersion,
        createdAt: now,
        attempts: 0,
        nextAttemptAt: now,
      });
      await this.ctx.storage.put({
        [STORAGE_KEY]: encodeSectionDoc(section),
        [CONTENT_OUTBOX_KEY]: this.#contentOutbox,
        [CONTENT_SEQUENCE_KEY]: this.#contentSequence,
      });
      await this.#drainContentOutbox();
    } else {
      await this.#persist(section);
    }
    this.#broadcastChange(section, previousVersion, snapshot);
    return { status: "applied", ...snapshot };
  }

  async #drainContentOutbox(): Promise<void> {
    while (this.#contentOutbox.length > 0) {
      const event = this.#contentOutbox[0]!;
      const now = Date.now();
      if ((event.nextAttemptAt ?? 0) > now) return;
      try {
        await this.env.DOCUMENT_COORDINATOR_DO.getByName(event.docId).publishSectionContentEvent(event);
      } catch (error) {
        event.attempts = (event.attempts ?? 0) + 1;
        const terminal = error instanceof Error && error.message.includes("wrong document");
        if (
          terminal ||
          event.attempts >= CONTENT_MAX_ATTEMPTS ||
          now - (event.createdAt ?? now) >= CONTENT_RETENTION_MS
        ) {
          if (terminal) {
            this.#contentOutbox.shift();
            await this.ctx.storage.put(CONTENT_OUTBOX_KEY, this.#contentOutbox);
            logReconciliationLifecycle("discarded_wrong_route", event.attempts);
            continue;
          }
          try {
            await this.env.DOCUMENT_COORDINATOR_DO.getByName(event.docId).discardSectionContentEvent(event);
            const dead =
              (await this.ctx.storage.get<Array<Record<string, unknown>>>(CONTENT_DEAD_LETTER_KEY)) ?? [];
            dead.push({
              sequence: event.sequence,
              docId: event.docId,
              sectionId: event.sectionId,
              actorId: event.actorId,
              attempts: event.attempts,
              deadLetteredAt: now,
            });
            await this.ctx.storage.put(CONTENT_DEAD_LETTER_KEY, dead.slice(-100));
            this.#contentOutbox.shift();
            await this.ctx.storage.put(CONTENT_OUTBOX_KEY, this.#contentOutbox);
            logReconciliationLifecycle("resync_required", event.attempts);
            continue;
          } catch {
            // Retry until the coordinator durably acknowledges the discard.
          }
        }
        const retryDelayMs = Math.min(60_000, 1_000 * 2 ** (event.attempts - 1));
        event.nextAttemptAt = now + retryDelayMs;
        await this.ctx.storage.put(CONTENT_OUTBOX_KEY, this.#contentOutbox);
        await this.#scheduleNextAlarm();
        logReconciliationLifecycle("retry_scheduled", event.attempts, retryDelayMs);
        return;
      }
      this.#contentOutbox.shift();
      await this.ctx.storage.put(CONTENT_OUTBOX_KEY, this.#contentOutbox);
      logReconciliationLifecycle("delivered", event.attempts ?? 0);
    }
  }

  /** Markdown-level unified diff of what changed since `baseVersion` (KTD5). */
  async diffSince(baseVersion: string): Promise<string> {
    const section = await this.#getSection();
    const decodedBaseVersion = decodeBaseVersion(baseVersion);
    this.#assertBaseVersionFresh(decodedBaseVersion);
    return diffSinceSection(section, decodedBaseVersion);
  }

  /**
   * Sends a `ChangeNotification` (new `baseVersion` + the diff covering just
   * this update, per `diffSince`) to every currently-open WebSocket
   * connection (U6/R10/R11). A send failing for one dead-but-not-yet-closed
   * socket must not prevent the rest from receiving the broadcast.
   */
  #broadcastChange(section: SectionDoc, previousVersion: BaseVersion, snapshot: SectionSnapshot): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;

    const message: ChangeNotification = {
      baseVersion: snapshot.baseVersion,
      diff: diffAgainstMarkdown(section, previousVersion, snapshot.markdown),
    };
    const payload = JSON.stringify(message);

    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        // A socket that's already broken (but not yet reported closed) must
        // not stop delivery to the remaining subscribers.
      }
    }
  }

  /**
   * Accepts a WebSocket upgrade for the one-way change-notification channel
   * (U6). Not part of the RPC surface -- reached via a plain `fetch()` call
   * against this DO's stub, matching `src/mcp/tools/change-awareness.ts`'s
   * `subscribe` handler.
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade request.", { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * One-way broadcast only -- no messages are ever expected FROM a
   * subscriber, so any inbound message is deliberately ignored rather than
   * handled.
   */
  override webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): void {}

  /** Hibernation API cleanup hook; there's no additional per-socket state to release. */
  override webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): void {
    ws.close();
  }

  /**
   * Compaction tick (KTD6/U8), invoked by the Durable Objects Alarms API
   * every `RETENTION_WINDOW_MS`. See that constant's doc comment for the
   * full two-phase (checkpoint-then-promote) design and its retention-
   * window guarantee.
   *
   * Per this class's own doc comment: relies on the Durable Objects
   * single-instance-processes-one-request-at-a-time guarantee for safety
   * against an in-flight `updateMarkdown` -- this method freely reads and
   * replaces `#section`/persisted storage without any additional locking.
   */
  override async alarm(): Promise<void> {
    const section = await this.#getSection();
    await this.#drainContentOutbox();
    const now = Date.now();
    if (now < this.#compactionDueAt) {
      await this.#scheduleNextAlarm();
      return;
    }

    const currentVersion = getBaseVersion(section);
    const pending = await this.ctx.storage.get<BaseVersion>(PENDING_CHECKPOINT_KEY);
    const hasPendingPromotion =
      pending !== undefined &&
      (this.#retentionFloor === undefined || !bytesEqual(pending, this.#retentionFloor));

    const storageUpdates: Record<string, unknown> = {};
    let clearPendingCheckpoint = false;

    if (hasPendingPromotion) {
      const changedSincePending = !bytesEqual(currentVersion, pending);
      // Promote the checkpoint captured at the PREVIOUS tick into the
      // active retention floor, physically compacting everything older
      // than it out of the live doc.
      const compacted = compactSectionDoc(section, pending);
      this.#section = compacted;
      const compactedVersion = getBaseVersion(compacted);
      const nextFloor = changedSincePending ? pending : compactedVersion;
      this.#retentionFloor = nextFloor;
      storageUpdates[STORAGE_KEY] = encodeSectionDoc(compacted);
      storageUpdates[RETENTION_FLOOR_KEY] = nextFloor;

      if (changedSincePending) {
        // Edits arrived after `pending` was captured; stage the post-compaction
        // snapshot for promotion at the NEXT tick so every `baseVersion` keeps
        // at least one full `RETENTION_WINDOW_MS` before becoming stale.
        storageUpdates[PENDING_CHECKPOINT_KEY] = compactedVersion;
      } else {
        // No edits arrived since `pending`; floor now matches live state, so
        // clear the pending checkpoint and skip redundant writes on idle ticks.
        clearPendingCheckpoint = true;
      }
    } else if (this.#retentionFloor === undefined || !bytesEqual(currentVersion, this.#retentionFloor)) {
      // Capture a fresh checkpoint now, to be promoted (and used as the next
      // compaction's boundary) at the NEXT tick, `RETENTION_WINDOW_MS` from
      // now.
      if (pending === undefined || !bytesEqual(currentVersion, pending)) {
        storageUpdates[PENDING_CHECKPOINT_KEY] = currentVersion;
      }
    } else if (pending !== undefined) {
      clearPendingCheckpoint = true;
    }

    // Unlike the presence sweep in `document-coordinator-do.ts`, this alarm
    // always reschedules itself -- compaction needs to keep running for as
    // long as the section exists, not just while some transient condition
    // (a connected agent) holds.
    this.#compactionDueAt = now + RETENTION_WINDOW_MS;
    storageUpdates[COMPACTION_DUE_KEY] = this.#compactionDueAt;
    await this.ctx.storage.put(storageUpdates);
    if (clearPendingCheckpoint) {
      await this.ctx.storage.delete(PENDING_CHECKPOINT_KEY);
    }
    await this.#scheduleNextAlarm();
  }
}
