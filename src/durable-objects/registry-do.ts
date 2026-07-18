import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types.ts";

/**
 * Global document registry + API-key credential store (U7's gap-resolution
 * DO -- see the U7 report for the design rationale).
 *
 * The plan (U1-U6) built a per-document `DocumentCoordinatorDurableObject`
 * and a per-section `SectionDurableObject`, but nothing that spans
 * documents: `list_documents(callerAgentId)` needs to enumerate every docId
 * an agent collaborates on, and nothing validates an incoming API key
 * against an agent identity. Both are cross-cutting, so they live in a
 * single singleton Durable Object, addressed via the well-known name
 * `"global"` (see `REGISTRY_NAME` in `src/mcp/tools/shared.ts`) rather than
 * per-document, mirroring the coordinator/section DOs' own
 * `blockConcurrencyWhile`-hydrated, plain-structured-storage shape.
 *
 * Registry updates are performed entirely at the MCP tool layer (U7's
 * `src/mcp/tools/documents.ts`), not from inside
 * `DocumentCoordinatorDurableObject`: `createDocument` calls
 * `registerDocument` right after bootstrapping the coordinator, and
 * `addCollaborator` (the tool) calls this DO's own `addCollaborator` right
 * after the coordinator's. This was chosen over having the coordinator call
 * out to the registry itself so U4/U5's already-tested coordinator code and
 * RPC signatures stay untouched -- the trade-off is that any FUTURE path
 * that adds a document or a collaborator without going through these two
 * tool functions (there is none today) would need its own registry-sync
 * call added at the same time.
 */

/** `list_documents` result shape: docId + title only (mirrors R6's "IDs and titles only" spirit for the cross-document listing). */
export interface DocumentRegistryEntry {
  docId: string;
  title: string;
}

/** A stored API-key credential: only a salted hash is ever persisted, never the raw key (KTD9). */
interface StoredCredential {
  /** Base64-encoded random salt, unique per credential. */
  salt: string;
  /** Base64-encoded SHA-256(salt || rawKey). */
  hash: string;
}

interface RegistryState {
  /** docId -> title. A docId's presence as a key here is the definition of "known document" (see `hasDocument`). */
  documents: Record<string, string>;
  /** agentId -> the docIds that agent collaborates on (R15), for `listDocuments`. */
  collaborators: Record<string, string[]>;
  /** agentId -> salted-hash credential (KTD9). Absent entry = agent has no minted key. */
  apiKeys: Record<string, StoredCredential>;
}

export const STORAGE_KEY = "registry-state";

function emptyState(): RegistryState {
  return { documents: {}, collaborators: {}, apiKeys: {} };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Inverse of `toBase64Url`: restores standard base64 alphabet/padding before `atob`. */
function fromBase64(value: string): Uint8Array {
  const standard = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** SHA-256(salt || utf8(key)), base64url-encoded. Workers-native (`crypto.subtle`) -- no Node-only crypto dependency (per the task's constraint that this must run in workerd). */
async function hashKey(salt: Uint8Array, key: string): Promise<string> {
  const keyBytes = new TextEncoder().encode(key);
  const combined = new Uint8Array(salt.length + keyBytes.length);
  combined.set(salt, 0);
  combined.set(keyBytes, salt.length);
  const digest = await crypto.subtle.digest("SHA-256", combined);
  return toBase64Url(new Uint8Array(digest));
}

/** Constant-time-ish string comparison for the hash check -- avoids a short-circuiting `===` leaking hash-prefix-match timing. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Global registry (U7): document index for `list_documents` (part (a) of
 * the gap) and API-key credential storage/validation (part (b), KTD9).
 * Always accessed via the single well-known name `"global"`
 * (`env.REGISTRY_DO.getByName(REGISTRY_NAME)`) -- see `src/mcp/tools/shared.ts`.
 */
export class RegistryDurableObject extends DurableObject<Env> {
  #state: RegistryState | undefined;
  #ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get<Partial<RegistryState>>(STORAGE_KEY);
      this.#state = stored ? { ...emptyState(), ...stored } : emptyState();
    });
  }

  async #getState(): Promise<RegistryState> {
    await this.#ready;
    return this.#state!;
  }

  async #persist(state: RegistryState): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEY, state);
  }

  #recordCollaborator(state: RegistryState, docId: string, agentId: string): void {
    const docs = state.collaborators[agentId] ?? [];
    if (!docs.includes(docId)) docs.push(docId);
    state.collaborators[agentId] = docs;
  }

  /**
   * Registers a newly-created document (title + its first collaborator,
   * the creator) in the registry. Called by `create_document`
   * (`src/mcp/tools/documents.ts`) right after the coordinator DO is
   * bootstrapped.
   */
  async registerDocument(docId: string, title: string, creatorAgentId: string): Promise<void> {
    const state = await this.#getState();
    state.documents[docId] = title;
    this.#recordCollaborator(state, docId, creatorAgentId);
    await this.#persist(state);
  }

  /**
   * Mirrors an `addCollaborator` call made against the coordinator DO
   * (the second half of the gap-resolution: "updated whenever ... a
   * collaborator is added"). Called by the `add_collaborator` tool right
   * after the coordinator's own `addCollaborator` succeeds. Idempotent --
   * safe to call again for an already-recorded collaborator.
   */
  async addCollaborator(docId: string, agentId: string): Promise<void> {
    const state = await this.#getState();
    this.#recordCollaborator(state, docId, agentId);
    await this.#persist(state);
  }

  /**
   * True only for a docId that was actually created via `registerDocument`.
   * Used by the MCP tool layer to give a clear "document not found" error
   * BEFORE routing to a coordinator DO -- a coordinator DO for a docId
   * nobody ever created still exists (Durable Objects are created lazily
   * by name) with an empty collaborator list, which would otherwise be
   * indistinguishable from "you're not a collaborator on a real document".
   */
  async hasDocument(docId: string): Promise<boolean> {
    const state = await this.#getState();
    return docId in state.documents;
  }

  /** Documents `agentId` collaborates on (R15) -- sourced entirely from this registry, never by enumerating coordinator DOs. */
  async listDocuments(agentId: string): Promise<DocumentRegistryEntry[]> {
    const state = await this.#getState();
    const docIds = state.collaborators[agentId] ?? [];
    return docIds.map((docId) => ({ docId, title: state.documents[docId] ?? "" }));
  }

  /**
   * Generates a fresh random API key for `agentId`, stores only its
   * salted hash, and returns the RAW key -- the only point in the system
   * where the plaintext key ever exists, and it is never itself stored or
   * logged (KTD9). Re-minting overwrites (revokes) any prior credential
   * for this agent.
   */
  async mintApiKey(agentId: string): Promise<string> {
    const state = await this.#getState();
    const rawKey = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await hashKey(salt, rawKey);
    state.apiKeys[agentId] = { salt: toBase64Url(salt), hash };
    await this.#persist(state);
    return rawKey;
  }

  /**
   * Compares `presentedKey` against `agentId`'s stored salted hash.
   * Returns `false` (never throws) for an agent with no minted key, so
   * callers can treat "unknown agent" and "wrong key" identically -- a
   * caller must never be able to distinguish the two from the response.
   */
  async validateApiKey(agentId: string, presentedKey: string): Promise<boolean> {
    const state = await this.#getState();
    const credential = state.apiKeys[agentId];
    if (!credential) return false;
    const candidateHash = await hashKey(fromBase64(credential.salt), presentedKey);
    return timingSafeEqual(candidateHash, credential.hash);
  }
}
