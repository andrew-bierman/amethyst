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
 * No WebSocket handling ships in this unit or this plan -- SectionDO is only
 * ever reachable via the coordinator's RPC routing (KTD9), and there is no
 * live-editing path in this codebase.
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
   * live document, persists the result, and returns the new snapshot.
   */
  async updateMarkdown(newMarkdown: string, baseVersion: string): Promise<SectionSnapshot> {
    const section = await this.#getSection();
    applyMarkdown(section, decodeBaseVersion(baseVersion), newMarkdown);
    await this.#persist(section);
    return {
      markdown: renderMarkdown(section),
      baseVersion: encodeBaseVersion(getBaseVersion(section)),
    };
  }

  /** Markdown-level unified diff of what changed since `baseVersion` (KTD5). */
  async diffSince(baseVersion: string): Promise<string> {
    const section = await this.#getSection();
    return diffSinceSection(section, decodeBaseVersion(baseVersion));
  }
}
