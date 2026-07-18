import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types.ts";
import {
  applyMarkdown,
  createSectionDoc,
  decodeSectionDoc,
  diffSince as diffSinceSection,
  encodeSectionDoc,
  getBaseVersion,
  renderMarkdown,
  type SectionDoc,
} from "../crdt/section-doc.ts";
import type { BaseVersion } from "../crdt/state-vector.ts";

/** The DO storage key the section's full encoded Yjs state is persisted under. */
const STORAGE_KEY = "ydoc-state";

/**
 * Encode a `BaseVersion` (an opaque `Uint8Array` token per KTD3) as a
 * transport-friendly base64 string. This is the only place outside crdt/
 * that touches the token's bytes, and only to change encoding -- callers of
 * this DO must still treat the string as opaque.
 */
function encodeBaseVersion(version: BaseVersion): string {
  let binary = "";
  for (let i = 0; i < version.length; i++) binary += String.fromCharCode(version[i]!);
  return btoa(binary);
}

function decodeBaseVersion(token: string): BaseVersion {
  const binary = atob(token);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The shape returned by `readMarkdown`/`updateMarkdown`. */
export interface SectionSnapshot {
  markdown: string;
  /** Opaque cursor token (base64) -- echo back verbatim on the next write. */
  baseVersion: string;
}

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
 * Persistence is intentionally simple for U3: the full encoded Yjs state
 * (`encodeSectionDoc`, i.e. `Y.encodeStateAsUpdate`) is written to a single
 * storage key after every successful `updateMarkdown`. The snapshot+compact
 * optimization from KTD6 (bounding storage growth over "days to weeks" of
 * edits) is explicitly U8's job, not this unit's.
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
  #ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Blocks all RPC methods (they're invoked after the constructor returns)
    // until hydration completes, per the Durable Objects blockConcurrencyWhile
    // pattern for lazy/blocking hydration.
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get<Uint8Array>(STORAGE_KEY);
      this.#section = stored ? decodeSectionDoc(stored) : createSectionDoc("");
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
  async updateMarkdown(newMarkdown: string, baseVersion: string): Promise<SectionSnapshot> {
    const section = await this.#getSection();
    // Captured BEFORE applying this write, so the broadcast diff (below)
    // covers exactly this update -- not the (possibly much staler) version
    // the caller itself last read.
    const previousVersion = getBaseVersion(section);

    applyMarkdown(section, decodeBaseVersion(baseVersion), newMarkdown);
    await this.#persist(section);

    const snapshot: SectionSnapshot = {
      markdown: renderMarkdown(section),
      baseVersion: encodeBaseVersion(getBaseVersion(section)),
    };
    this.#broadcastChange(section, previousVersion, snapshot);
    return snapshot;
  }

  /** Markdown-level unified diff of what changed since `baseVersion` (KTD5). */
  async diffSince(baseVersion: string): Promise<string> {
    const section = await this.#getSection();
    return diffSinceSection(section, decodeBaseVersion(baseVersion));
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
      diff: diffSinceSection(section, previousVersion),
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
    if (request.headers.get("Upgrade") !== "websocket") {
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
}
