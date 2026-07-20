import { DurableObject } from "cloudflare:workers";
import { LEGACY_TENANT_ID, type TenantId, tenantIdSchema, tenantPrincipalId } from "../auth/tenant.ts";
import {
  BETA_EVENTS_PER_EXERCISE_LIMIT,
  BETA_EXERCISE_LIMIT,
  type BetaContributionEvent,
  type BetaExerciseRecord,
  type RegisterBetaExerciseInput,
} from "../beta/telemetry.ts";
import type { DocumentRole } from "../contracts/operations.ts";
import { base64UrlToBytes, bytesToBase64Url } from "../shared/base64.ts";
import { timingSafeEqual } from "../shared/timing-safe-equal.ts";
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
  /** Public identifier used to target rotation/revocation without exposing key material. */
  credentialId: string;
  /** Base64-encoded random salt, unique per credential. */
  salt: string;
  /** Base64-encoded SHA-256(salt || rawKey). */
  hash: string;
  createdAt: string;
  createdBy: string;
  /** Immutable organization authority; legacy records are backfilled in place. */
  tenantId: TenantId;
}

interface BrowserInvite {
  inviteId: string;
  salt: string;
  hash: string;
  docId: string;
  /** Human-provided audit label only; never reused as an authenticated identity. */
  principalLabel: string;
  role: Exclude<DocumentRole, "owner">;
  environment: Env["AMETHYST_ENV"];
  expiresAt: number;
  createdBy: string;
  usedAt?: number;
  pendingBrowserPrincipalId?: string;
  tenantId: TenantId;
}

interface BrowserSession {
  sessionId: string;
  salt: string;
  hash: string;
  csrfSalt: string;
  csrfHash: string;
  principalId: string;
  docId: string;
  sponsorId: string;
  environment: Env["AMETHYST_ENV"];
  expiresAt: number;
  revokedAt?: number;
  tenantId: TenantId;
}

export interface BrowserAuditEvent {
  id: string;
  timestamp: string;
  action:
    | "invite_created"
    | "invite_exchanged"
    | "invite_rejected"
    | "session_revoked"
    | "realtime_closure_dead_lettered";
  actorId: string;
  docId?: string;
  principalId?: string;
  result: "succeeded" | "rejected";
  code?: string;
}

export type InviteExchangeResult =
  | {
      ok: true;
      sessionCookie: string;
      csrfToken: string;
      principalId: string;
      docId: string;
      role: "editor" | "viewer";
      expiresAt: number;
      tenantId: TenantId;
    }
  | { ok: false; code: "invalid_invite" | "retryable_exchange" };

export type CredentialAction = "mint" | "rotate" | "revoke";

export interface CredentialAuditEvent {
  id: string;
  timestamp: string;
  action: CredentialAction;
  actorId: string;
  agentId: string;
  tenantId: TenantId;
  credentialId?: string;
  reason: string;
  result: "succeeded" | "rejected";
  code?: "credential_exists" | "credential_not_found";
}

export interface CredentialAuditPage {
  events: CredentialAuditEvent[];
  /** Offset for the next older page; absent when retention has been exhausted. */
  nextCursor?: number;
}

export type CredentialMutationResult =
  | { ok: true; credentialId: string; apiKey?: string }
  | { ok: false; code: "credential_exists" | "credential_not_found" };

export interface BetaExerciseDeletionAuditEvent {
  id: string;
  timestamp: string;
  exerciseId: string;
  documentId: string;
  actorId: string;
  reason: string;
}

interface RegistryState {
  /** docId -> title. A docId's presence as a key here is the definition of "known document" (see `hasDocument`). */
  documents: Record<string, string>;
  /** docId -> immutable tenant; absent persisted values migrate to legacy. */
  documentTenants: Record<string, TenantId>;
  /** agentId -> the docIds that agent collaborates on (R15), for `listDocuments`. */
  collaborators: Record<string, string[]>;
  /** agentId -> salted-hash credential (KTD9). Absent entry = agent has no minted key. */
  apiKeys: Record<string, StoredCredential>;
  /** Append-only, redacted operator activity. Raw keys and hashes never enter this list. */
  credentialAudit: CredentialAuditEvent[];
  browserInvites: Record<string, BrowserInvite>;
  browserSessions: Record<string, BrowserSession>;
  browserAudit: BrowserAuditEvent[];
  /** Durable per-document socket invalidations; removed only after that coordinator acknowledges closure. */
  realtimeClosures: Record<
    string,
    {
      principalId: string;
      docId: string;
      reason: string;
      createdAt: number;
      attempts?: number;
      nextAttemptAt?: number;
    }
  >;
  /** Operator-registered beta exercises; product events corroborate the facilitator ledger. */
  betaExercises: Record<string, BetaExerciseRecord>;
  /** A document belongs to at most one active beta exercise. */
  betaExerciseByDocument: Record<string, string>;
  /** Redacted proof of destructive beta-evidence deletion. */
  betaDeletionAudit: BetaExerciseDeletionAuditEvent[];
}

export const STORAGE_KEY = "registry-state";
/** Bounded beta retention; oldest events are discarded once this cap is reached. */
export const CREDENTIAL_AUDIT_LIMIT = 1_000;
export const CREDENTIAL_AUDIT_PAGE_LIMIT = 100;
export const BROWSER_INVITE_LIMIT = 1_000;
export const BROWSER_SESSION_LIMIT = 1_000;
export const BROWSER_INVITES_PER_DOCUMENT_LIMIT = 100;
export const BROWSER_SESSIONS_PER_DOCUMENT_LIMIT = 100;
export const BROWSER_INVITES_PER_SPONSOR_LIMIT = 200;
export const BROWSER_SESSIONS_PER_SPONSOR_LIMIT = 200;
export const REALTIME_CLOSURE_LIMIT = 2_000;
const REALTIME_CLOSURE_MAX_ATTEMPTS = 8;
const REALTIME_CLOSURE_RETENTION_MS = 60 * 60 * 1000;
const RETRY_BASE_MS = 1_000;

function emptyState(): RegistryState {
  return {
    documents: {},
    documentTenants: {},
    collaborators: {},
    apiKeys: {},
    credentialAudit: [],
    browserInvites: {},
    browserSessions: {},
    browserAudit: [],
    realtimeClosures: {},
    betaExercises: {},
    betaExerciseByDocument: {},
    betaDeletionAudit: [],
  };
}

function credentialStorageKey(agentId: string, tenantId: TenantId): string {
  return tenantId === LEGACY_TENANT_ID
    ? agentId
    : `${tenantId.length}:${tenantId}${agentId.length}:${agentId}`;
}

async function credentialPrincipalId(agentId: string, tenantId: TenantId): Promise<string> {
  return tenantId === LEGACY_TENANT_ID ? agentId : tenantPrincipalId(tenantId, agentId);
}

async function betaParticipantId(exerciseId: string, principalId: string): Promise<string> {
  const material = new TextEncoder().encode(`${exerciseId.length}:${exerciseId}${principalId}`);
  const digest = await crypto.subtle.digest("SHA-256", material);
  return `participant_${bytesToBase64Url(new Uint8Array(digest))}`;
}

/** SHA-256(salt || utf8(key)), base64url-encoded. Workers-native (`crypto.subtle`) -- no Node-only crypto dependency (per the task's constraint that this must run in workerd). */
async function hashKey(salt: Uint8Array, key: string): Promise<string> {
  const keyBytes = new TextEncoder().encode(key);
  const combined = new Uint8Array(salt.length + keyBytes.length);
  combined.set(salt, 0);
  combined.set(keyBytes, salt.length);
  const digest = await crypto.subtle.digest("SHA-256", combined);
  return bytesToBase64Url(new Uint8Array(digest));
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
  /** Serializes credential read-await-write cycles across RPC event interleaving. */
  #credentialMutationTail: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get<Partial<RegistryState>>(STORAGE_KEY);
      this.#state = stored ? { ...emptyState(), ...stored } : emptyState();
      let migrated = false;
      for (const docId of Object.keys(this.#state.documents)) {
        if (!this.#state.documentTenants[docId]) {
          this.#state.documentTenants[docId] = LEGACY_TENANT_ID;
          migrated = true;
        }
      }
      // Credentials created before U2 did not have public identifiers or
      // audit metadata. Backfill identifiers in-place without changing their
      // salt/hash, so upgrades preserve every live key.
      for (const credential of Object.values(this.#state.apiKeys)) {
        if (!credential.credentialId) {
          credential.credentialId = crypto.randomUUID();
          credential.createdAt = credential.createdAt ?? new Date().toISOString();
          credential.createdBy = credential.createdBy ?? "legacy-migration";
          migrated = true;
        }
        if (!credential.tenantId) {
          credential.tenantId = LEGACY_TENANT_ID;
          migrated = true;
        }
      }
      for (const event of this.#state.credentialAudit) {
        if (!event.tenantId) {
          event.tenantId = LEGACY_TENANT_ID;
          migrated = true;
        }
      }
      for (const invite of Object.values(this.#state.browserInvites)) {
        if (!invite.tenantId) {
          invite.tenantId = LEGACY_TENANT_ID;
          migrated = true;
        }
      }
      for (const session of Object.values(this.#state.browserSessions)) {
        if (!session.tenantId) {
          session.tenantId = LEGACY_TENANT_ID;
          migrated = true;
        }
      }
      if (migrated) await ctx.storage.put(STORAGE_KEY, this.#state);
    });
  }

  async #getState(): Promise<RegistryState> {
    await this.#ready;
    return this.#state!;
  }

  async #persist(state: RegistryState): Promise<void> {
    await this.ctx.storage.put(STORAGE_KEY, state);
  }

  #audit(state: RegistryState, event: Omit<CredentialAuditEvent, "id" | "timestamp">): void {
    state.credentialAudit.push({
      ...event,
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
    });
    if (state.credentialAudit.length > CREDENTIAL_AUDIT_LIMIT) {
      state.credentialAudit.splice(0, state.credentialAudit.length - CREDENTIAL_AUDIT_LIMIT);
    }
  }

  #browserAudit(state: RegistryState, event: Omit<BrowserAuditEvent, "id" | "timestamp">): void {
    state.browserAudit.push({ ...event, id: crypto.randomUUID(), timestamp: new Date().toISOString() });
    if (state.browserAudit.length > CREDENTIAL_AUDIT_LIMIT) {
      state.browserAudit.splice(0, state.browserAudit.length - CREDENTIAL_AUDIT_LIMIT);
    }
  }

  async #tokenRecord(): Promise<{ id: string; secret: string; salt: string; hash: string }> {
    const id = crypto.randomUUID();
    const secret = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const saltBytes = crypto.getRandomValues(new Uint8Array(16));
    return { id, secret, salt: bytesToBase64Url(saltBytes), hash: await hashKey(saltBytes, secret) };
  }

  async #matches(salt: string, hash: string, secret: string): Promise<boolean> {
    return timingSafeEqual(await hashKey(base64UrlToBytes(salt), secret), hash);
  }

  async createBrowserInvite(
    docId: string,
    principalId: string,
    role: "editor" | "viewer",
    expiresAt: number,
    actorId: string,
    environment: Env["AMETHYST_ENV"],
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<
    { ok: true; inviteToken: string; expiresAt: number } | { ok: false; code: "capacity_exceeded" }
  > {
    const inviteTenantId = tenantIdSchema.parse(tenantId);
    return this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      this.#pruneBrowserRecords(state, Date.now());
      const perDocument = Object.values(state.browserInvites).filter(
        (invite) => invite.docId === docId,
      ).length;
      const perSponsor = Object.values(state.browserInvites).filter(
        (invite) => invite.createdBy === actorId,
      ).length;
      if (
        Object.keys(state.browserInvites).length >= BROWSER_INVITE_LIMIT ||
        perDocument >= BROWSER_INVITES_PER_DOCUMENT_LIMIT ||
        perSponsor >= BROWSER_INVITES_PER_SPONSOR_LIMIT
      ) {
        this.#browserAudit(state, {
          action: "invite_rejected",
          actorId,
          docId,
          principalId,
          result: "rejected",
          code: "capacity_exceeded",
        });
        await this.#persist(state);
        return { ok: false as const, code: "capacity_exceeded" as const };
      }
      const token = await this.#tokenRecord();
      state.browserInvites[token.id] = {
        inviteId: token.id,
        salt: token.salt,
        hash: token.hash,
        docId,
        principalLabel: principalId,
        role,
        environment,
        expiresAt,
        createdBy: actorId,
        tenantId: inviteTenantId,
      };
      this.#browserAudit(state, {
        action: "invite_created",
        actorId,
        docId,
        principalId,
        result: "succeeded",
      });
      await this.#persist(state);
      return { ok: true as const, inviteToken: `${token.id}.${token.secret}`, expiresAt };
    });
  }

  async exchangeBrowserInvite(
    inviteToken: string,
    environment: Env["AMETHYST_ENV"],
    sessionExpiresAt: number,
    failurePoint?: "after_coordinator_grant" | "after_grant_and_compensation_failure",
  ): Promise<InviteExchangeResult> {
    return this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      this.#pruneBrowserRecords(state, Date.now());
      const [inviteId, secret] = inviteToken.split(".", 2);
      const invite = inviteId ? state.browserInvites[inviteId] : undefined;
      if (invite?.pendingBrowserPrincipalId) {
        try {
          await this.env.DOCUMENT_COORDINATOR_DO.getByName(invite.docId).compensateBrowserGrant(
            invite.pendingBrowserPrincipalId,
          );
          await this.removeCollaborator(invite.docId, invite.pendingBrowserPrincipalId);
          delete invite.pendingBrowserPrincipalId;
          await this.#persist(state);
        } catch {
          return { ok: false, code: "retryable_exchange" };
        }
      }
      const valid =
        invite &&
        secret &&
        !invite.usedAt &&
        invite.expiresAt > Date.now() &&
        invite.environment === environment &&
        (await this.#matches(invite.salt, invite.hash, secret));
      if (!valid || !invite) {
        this.#browserAudit(state, {
          action: "invite_rejected",
          actorId: "browser",
          result: "rejected",
          code: "invalid_invite",
        });
        await this.#persist(state);
        return { ok: false, code: "invalid_invite" };
      }
      const perDocument = Object.values(state.browserSessions).filter(
        (session) => session.docId === invite.docId,
      ).length;
      const perSponsor = Object.values(state.browserSessions).filter(
        (session) => session.sponsorId === invite.createdBy,
      ).length;
      if (
        Object.keys(state.browserSessions).length >= BROWSER_SESSION_LIMIT ||
        perDocument >= BROWSER_SESSIONS_PER_DOCUMENT_LIMIT ||
        perSponsor >= BROWSER_SESSIONS_PER_SPONSOR_LIMIT
      ) {
        this.#browserAudit(state, {
          action: "invite_rejected",
          actorId: "browser",
          docId: invite.docId,
          result: "rejected",
          code: "capacity_exceeded",
        });
        await this.#persist(state);
        return { ok: false, code: "invalid_invite" };
      }
      // An invite authenticates a fresh browser-only identity scoped to one
      // document. It can never impersonate an existing API-key principal.
      const browserSubject = `browser:${invite.inviteId}`;
      const browserPrincipalId =
        invite.tenantId === LEGACY_TENANT_ID
          ? browserSubject
          : await tenantPrincipalId(invite.tenantId, browserSubject);
      invite.pendingBrowserPrincipalId = browserPrincipalId;
      await this.#persist(state);
      try {
        await this.env.DOCUMENT_COORDINATOR_DO.getByName(invite.docId).addCollaborator(
          browserPrincipalId,
          invite.createdBy,
          invite.role,
        );
        if (failurePoint) throw new Error("Injected exchange failure");
        await this.addCollaborator(invite.docId, browserPrincipalId);
      } catch {
        this.#browserAudit(state, {
          action: "invite_rejected",
          actorId: "browser",
          docId: invite.docId,
          result: "rejected",
          code: "grant_retryable",
        });
        try {
          if (failurePoint === "after_grant_and_compensation_failure") {
            throw new Error("Injected compensation failure");
          }
          await this.env.DOCUMENT_COORDINATOR_DO.getByName(invite.docId).compensateBrowserGrant(
            browserPrincipalId,
          );
          await this.removeCollaborator(invite.docId, browserPrincipalId);
          delete invite.pendingBrowserPrincipalId;
        } catch {
          // Keep pending cleanup durable; retry reconciles it before expiry
          // or validity is considered.
          await this.ctx.storage.setAlarm(Date.now() + 1_000);
        }
        await this.#persist(state);
        return { ok: false, code: "retryable_exchange" };
      }
      invite.usedAt = Date.now();
      const session = await this.#tokenRecord();
      const csrf = await this.#tokenRecord();
      state.browserSessions[session.id] = {
        sessionId: session.id,
        salt: session.salt,
        hash: session.hash,
        csrfSalt: csrf.salt,
        csrfHash: csrf.hash,
        principalId: browserPrincipalId,
        docId: invite.docId,
        sponsorId: invite.createdBy,
        environment,
        expiresAt: Math.min(sessionExpiresAt, Date.now() + 8 * 60 * 60 * 1000),
        tenantId: invite.tenantId,
      };
      this.#browserAudit(state, {
        action: "invite_exchanged",
        actorId: browserPrincipalId,
        docId: invite.docId,
        principalId: browserPrincipalId,
        result: "succeeded",
      });
      delete state.browserInvites[invite.inviteId];
      await this.#persist(state);
      const stored = state.browserSessions[session.id]!;
      return {
        ok: true,
        sessionCookie: `${session.id}.${session.secret}`,
        csrfToken: csrf.secret,
        principalId: browserPrincipalId,
        docId: invite.docId,
        role: invite.role,
        expiresAt: stored.expiresAt,
        tenantId: invite.tenantId,
      };
    });
  }

  async validateBrowserSession(
    token: string,
    environment: Env["AMETHYST_ENV"],
    csrfToken?: string,
  ): Promise<
    { ok: true; principalId: string; sessionId: string; docId: string; tenantId: TenantId } | { ok: false }
  > {
    const state = await this.#getState();
    const [sessionId, secret] = token.split(".", 2);
    const session = sessionId ? state.browserSessions[sessionId] : undefined;
    if (
      !session ||
      !secret ||
      session.revokedAt ||
      session.expiresAt <= Date.now() ||
      session.environment !== environment ||
      !(await this.#matches(session.salt, session.hash, secret))
    )
      return { ok: false };
    if (csrfToken !== undefined && !(await this.#matches(session.csrfSalt, session.csrfHash, csrfToken)))
      return { ok: false };
    return {
      ok: true,
      principalId: session.principalId,
      sessionId: session.sessionId,
      docId: session.docId,
      tenantId: session.tenantId,
    };
  }

  #pruneBrowserRecords(state: RegistryState, now: number): void {
    for (const [id, invite] of Object.entries(state.browserInvites)) {
      if (invite.pendingBrowserPrincipalId) continue;
      const terminalAt = invite.usedAt ?? invite.expiresAt;
      if (invite.usedAt || terminalAt <= now) delete state.browserInvites[id];
    }
    for (const [id, session] of Object.entries(state.browserSessions)) {
      const terminalAt = session.revokedAt ?? session.expiresAt;
      if (session.revokedAt || terminalAt <= now) delete state.browserSessions[id];
    }
  }

  override async alarm(): Promise<void> {
    await this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      let pending = false;
      for (const invite of Object.values(state.browserInvites)) {
        if (!invite.pendingBrowserPrincipalId) continue;
        try {
          await this.env.DOCUMENT_COORDINATOR_DO.getByName(invite.docId).compensateBrowserGrant(
            invite.pendingBrowserPrincipalId,
          );
          await this.removeCollaborator(invite.docId, invite.pendingBrowserPrincipalId);
          delete invite.pendingBrowserPrincipalId;
        } catch {
          pending = true;
        }
      }
      this.#pruneBrowserRecords(state, Date.now());
      await this.#persist(state);
      await this.#drainRealtimeClosures(state);
      const nextClosureAt = Math.min(
        ...Object.values(state.realtimeClosures).map((closure) => closure.nextAttemptAt ?? Date.now()),
      );
      const nextAlarmAt = Math.min(pending ? Date.now() + 1_000 : Number.POSITIVE_INFINITY, nextClosureAt);
      if (Number.isFinite(nextAlarmAt)) await this.ctx.storage.setAlarm(nextAlarmAt);
    });
  }

  async browserStateCounts(): Promise<{ invites: number; sessions: number; audit: number }> {
    const state = await this.#getState();
    return {
      invites: Object.keys(state.browserInvites).length,
      sessions: Object.keys(state.browserSessions).length,
      audit: state.browserAudit.length,
    };
  }

  /** Newest-first redacted browser security events for the operator plane. */
  async listBrowserAudit(
    cursor = 0,
    limit = CREDENTIAL_AUDIT_PAGE_LIMIT,
  ): Promise<{
    events: BrowserAuditEvent[];
    nextCursor?: number;
  }> {
    const state = await this.#getState();
    const boundedLimit = Math.min(Math.max(1, limit), CREDENTIAL_AUDIT_PAGE_LIMIT);
    const newestFirst = [...state.browserAudit].reverse();
    const events = newestFirst.slice(cursor, cursor + boundedLimit);
    const nextCursor = cursor + events.length < newestFirst.length ? cursor + events.length : undefined;
    return { events, ...(nextCursor === undefined ? {} : { nextCursor }) };
  }

  async revokeBrowserSession(token: string, environment: Env["AMETHYST_ENV"]): Promise<boolean> {
    return this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      const [sessionId, secret] = token.split(".", 2);
      const session = sessionId ? state.browserSessions[sessionId] : undefined;
      if (
        !session ||
        !secret ||
        session.environment !== environment ||
        !(await this.#matches(session.salt, session.hash, secret))
      )
        return false;
      session.revokedAt = Date.now();
      this.#browserAudit(state, {
        action: "session_revoked",
        actorId: session.principalId,
        principalId: session.principalId,
        result: "succeeded",
      });
      delete state.browserSessions[session.sessionId];
      this.#enqueueRealtimeClosure(state, session.docId, session.principalId, "session_revoked");
      await this.#persist(state);
      await this.#attemptRealtimeClosures(state);
      return true;
    });
  }

  async revokeBrowserSessionsForPrincipal(
    docId: string,
    principalId: string,
    actorId: string,
  ): Promise<number> {
    return this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      let revoked = 0;
      for (const [sessionId, session] of Object.entries(state.browserSessions)) {
        if (session.docId !== docId || session.principalId !== principalId) continue;
        delete state.browserSessions[sessionId];
        revoked += 1;
        this.#browserAudit(state, {
          action: "session_revoked",
          actorId,
          docId,
          principalId,
          result: "succeeded",
        });
      }
      if (revoked > 0) await this.#persist(state);
      return revoked;
    });
  }

  async #serializeCredentialMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#credentialMutationTail.then(operation);
    this.#credentialMutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #createCredential(
    actorId: string,
    tenantId: TenantId,
  ): Promise<{ credential: StoredCredential; apiKey: string }> {
    const apiKey = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const credential: StoredCredential = {
      credentialId: crypto.randomUUID(),
      salt: bytesToBase64Url(salt),
      hash: await hashKey(salt, apiKey),
      createdAt: new Date().toISOString(),
      createdBy: actorId,
      tenantId,
    };
    return { credential, apiKey };
  }

  #recordCollaborator(state: RegistryState, docId: string, agentId: string): void {
    const docs = state.collaborators[agentId] ?? [];
    if (!docs.includes(docId)) docs.push(docId);
    state.collaborators[agentId] = docs;
  }

  #invalidateInvitesCreatedBy(state: RegistryState, principalId: string): void {
    for (const [inviteId, invite] of Object.entries(state.browserInvites)) {
      if (invite.createdBy === principalId) delete state.browserInvites[inviteId];
    }
  }

  #enqueueRealtimeClosure(state: RegistryState, docId: string, principalId: string, reason: string): void {
    const id = `${encodeURIComponent(principalId)}:${encodeURIComponent(docId)}`;
    const now = Date.now();
    state.realtimeClosures[id] = {
      principalId,
      docId,
      reason,
      createdAt: now,
      attempts: 0,
      nextAttemptAt: now,
    } as RegistryState["realtimeClosures"][string];
    const jobs = Object.entries(state.realtimeClosures);
    if (jobs.length > REALTIME_CLOSURE_LIMIT) {
      jobs.sort(([, a], [, b]) => a.createdAt - b.createdAt);
      for (const [jobId, dropped] of jobs.slice(0, jobs.length - REALTIME_CLOSURE_LIMIT)) {
        this.#browserAudit(state, {
          action: "realtime_closure_dead_lettered",
          actorId: "system",
          docId: dropped.docId,
          principalId: dropped.principalId,
          result: "rejected",
          code: "queue_capacity",
        });
        delete state.realtimeClosures[jobId];
      }
    }
  }

  #enqueuePrincipalClosures(state: RegistryState, principalId: string, reason: string): void {
    for (const docId of state.collaborators[principalId] ?? [])
      this.#enqueueRealtimeClosure(state, docId, principalId, reason);
  }

  async #drainRealtimeClosures(state: RegistryState): Promise<void> {
    let changed = false;
    for (const [id, closure] of Object.entries(state.realtimeClosures)) {
      const now = Date.now();
      const attempts = closure.attempts ?? 0;
      if ((closure.nextAttemptAt ?? closure.createdAt) > now) continue;
      if (
        attempts >= REALTIME_CLOSURE_MAX_ATTEMPTS ||
        now - closure.createdAt >= REALTIME_CLOSURE_RETENTION_MS
      ) {
        this.#browserAudit(state, {
          action: "realtime_closure_dead_lettered",
          actorId: "system",
          docId: closure.docId,
          principalId: closure.principalId,
          result: "rejected",
          code: "retry_exhausted",
        });
        delete state.realtimeClosures[id];
        changed = true;
        continue;
      }
      try {
        await this.env.DOCUMENT_COORDINATOR_DO.getByName(closure.docId).closeRealtimeForPrincipal(
          closure.principalId,
          closure.reason,
        );
        delete state.realtimeClosures[id];
        changed = true;
      } catch {
        closure.attempts = attempts + 1;
        closure.nextAttemptAt = now + Math.min(60_000, RETRY_BASE_MS * 2 ** attempts);
        changed = true;
      }
    }
    if (changed) await this.#persist(state);
  }

  async #attemptRealtimeClosures(state: RegistryState): Promise<void> {
    try {
      await this.#drainRealtimeClosures(state);
    } catch {
      // Mutation + closure jobs are already committed; never misreport them.
    }
    if (Object.keys(state.realtimeClosures).length > 0) {
      try {
        const next = Math.min(
          ...Object.values(state.realtimeClosures).map((closure) => closure.nextAttemptAt ?? Date.now()),
        );
        await this.ctx.storage.setAlarm(next);
      } catch {
        // A later registry alarm or mutation will reconcile durable jobs.
      }
    }
  }

  /** Realtime-only projection guard; ordinary document authority remains coordinator-owned. */
  async hasCollaboratorProjection(docId: string, principalId: string): Promise<boolean> {
    const state = await this.#getState();
    return (state.collaborators[principalId] ?? []).includes(docId);
  }

  /**
   * Registers a newly-created document (title + its first collaborator,
   * the creator) in the registry. Called by `create_document`
   * (`src/mcp/tools/documents.ts`) right after the coordinator DO is
   * bootstrapped.
   */
  async registerDocument(
    docId: string,
    title: string,
    creatorAgentId: string,
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<void> {
    const state = await this.#getState();
    const existingTenant = state.documentTenants[docId];
    if (existingTenant && existingTenant !== tenantId) {
      throw new Error("Document registry tenant conflicts with existing authority.");
    }
    state.documents[docId] = title;
    state.documentTenants[docId] = tenantId;
    this.#recordCollaborator(state, docId, creatorAgentId);
    await this.#persist(state);
  }

  async registerBetaExercise(
    input: RegisterBetaExerciseInput,
    registeredBy: string,
  ): Promise<{ ok: true; exercise: BetaExerciseRecord } | { ok: false; code: string }> {
    const state = await this.#getState();
    const coordinator = this.env.DOCUMENT_COORDINATOR_DO.getByName(input.documentId);
    if (!(await coordinator.hasDocumentAuthority()) || (await coordinator.getTenantId()) !== input.tenantId) {
      return { ok: false, code: "document_not_found" };
    }
    const existing = Object.hasOwn(state.betaExercises, input.exerciseId)
      ? state.betaExercises[input.exerciseId]
      : undefined;
    if (existing) {
      const same =
        existing.tenantId === input.tenantId &&
        existing.documentId === input.documentId &&
        existing.leadId === input.leadId &&
        existing.startedAt === input.startedAt;
      return same ? { ok: true, exercise: existing } : { ok: false, code: "exercise_conflict" };
    }
    if (Object.hasOwn(state.betaExerciseByDocument, input.documentId)) {
      return { ok: false, code: "document_already_registered" };
    }
    if (Object.keys(state.betaExercises).length >= BETA_EXERCISE_LIMIT) {
      return { ok: false, code: "exercise_capacity_exceeded" };
    }
    const exercise: BetaExerciseRecord = {
      ...input,
      registeredAt: new Date().toISOString(),
      registeredBy,
      events: [],
      technicalActivationCandidate: false,
    };
    state.betaExercises[input.exerciseId] = exercise;
    state.betaExerciseByDocument[input.documentId] = input.exerciseId;
    await this.#persist(state);
    return { ok: true, exercise };
  }

  async getBetaExercise(exerciseId: string): Promise<BetaExerciseRecord | undefined> {
    const state = await this.#getState();
    return Object.hasOwn(state.betaExercises, exerciseId) ? state.betaExercises[exerciseId] : undefined;
  }

  async deleteBetaExercise(exerciseId: string, actorId: string, reason: string): Promise<boolean> {
    const state = await this.#getState();
    if (!Object.hasOwn(state.betaExercises, exerciseId)) return false;
    const exercise = state.betaExercises[exerciseId]!;
    delete state.betaExercises[exerciseId];
    if (state.betaExerciseByDocument[exercise.documentId] === exerciseId) {
      delete state.betaExerciseByDocument[exercise.documentId];
    }
    state.betaDeletionAudit.push({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      exerciseId,
      documentId: exercise.documentId,
      actorId,
      reason,
    });
    if (state.betaDeletionAudit.length > CREDENTIAL_AUDIT_LIMIT) {
      state.betaDeletionAudit.splice(0, state.betaDeletionAudit.length - CREDENTIAL_AUDIT_LIMIT);
    }
    await this.#persist(state);
    return true;
  }

  async listBetaDeletionAudit(): Promise<BetaExerciseDeletionAuditEvent[]> {
    const state = await this.#getState();
    return [...state.betaDeletionAudit].reverse();
  }

  async recordBetaContribution(input: {
    tenantId: TenantId;
    documentId: string;
    principalId: string;
    surface: BetaContributionEvent["surface"];
    sectionId: string;
    documentRevision: number;
  }): Promise<{ recorded: boolean }> {
    const state = await this.#getState();
    const exerciseId = Object.hasOwn(state.betaExerciseByDocument, input.documentId)
      ? state.betaExerciseByDocument[input.documentId]
      : undefined;
    const exercise =
      exerciseId && Object.hasOwn(state.betaExercises, exerciseId)
        ? state.betaExercises[exerciseId]
        : undefined;
    if (!exercise || exercise.tenantId !== input.tenantId) return { recorded: false };
    const participantId = await betaParticipantId(exercise.exerciseId, input.principalId);

    const duplicate = exercise.events.some(
      (event) =>
        event.participantId === participantId &&
        event.surface === input.surface &&
        event.sectionId === input.sectionId &&
        event.documentRevision === input.documentRevision,
    );
    if (duplicate) return { recorded: false };

    exercise.events.push({
      id: crypto.randomUUID(),
      event: "beta.contribution_persisted",
      occurredAt: new Date().toISOString(),
      participantId,
      surface: input.surface,
      sectionId: input.sectionId,
      documentRevision: input.documentRevision,
    });
    if (exercise.events.length > BETA_EVENTS_PER_EXERCISE_LIMIT) {
      exercise.events.splice(0, exercise.events.length - BETA_EVENTS_PER_EXERCISE_LIMIT);
    }
    exercise.technicalActivationCandidate =
      new Set(exercise.events.map((event) => event.participantId)).size >= 2 &&
      new Set(exercise.events.map((event) => event.surface)).size >= 2;
    await this.#persist(state);
    return { recorded: true };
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

  /** Idempotent cleanup of the derived discovery projection. Never revokes coordinator authority. */
  async removeCollaborator(docId: string, agentId: string): Promise<void> {
    const state = await this.#getState();
    const docs = state.collaborators[agentId];
    if (!docs) return;
    state.collaborators[agentId] = docs.filter((candidate) => candidate !== docId);
    if (state.collaborators[agentId].length === 0) delete state.collaborators[agentId];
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
  async listDocuments(
    agentId: string,
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<DocumentRegistryEntry[]> {
    const state = await this.#getState();
    const docIds = state.collaborators[agentId] ?? [];
    return docIds
      .filter((docId) => state.documentTenants[docId] === tenantId)
      .map((docId) => ({ docId, title: state.documents[docId] ?? "" }));
  }

  /** Mint exactly once. A live credential is never silently replaced. */
  async mintApiKey(
    agentId: string,
    actorId: string,
    reason: string,
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<CredentialMutationResult> {
    const credentialTenantId = tenantIdSchema.parse(tenantId);
    return this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      const storageKey = credentialStorageKey(agentId, credentialTenantId);
      const existing = state.apiKeys[storageKey];
      if (existing) {
        this.#audit(state, {
          action: "mint",
          actorId,
          agentId,
          tenantId: credentialTenantId,
          credentialId: existing.credentialId,
          reason,
          result: "rejected",
          code: "credential_exists",
        });
        await this.#persist(state);
        return { ok: false, code: "credential_exists" };
      }

      const { credential, apiKey } = await this.#createCredential(actorId, credentialTenantId);
      state.apiKeys[storageKey] = credential;
      this.#audit(state, {
        action: "mint",
        actorId,
        agentId,
        tenantId: credentialTenantId,
        credentialId: credential.credentialId,
        reason,
        result: "succeeded",
      });
      await this.#persist(state);
      return { ok: true, credentialId: credential.credentialId, apiKey };
    });
  }

  /** Explicitly replace only the named agent's existing credential. */
  async rotateApiKey(
    agentId: string,
    actorId: string,
    reason: string,
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<CredentialMutationResult> {
    const credentialTenantId = tenantIdSchema.parse(tenantId);
    return this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      const storageKey = credentialStorageKey(agentId, credentialTenantId);
      const existing = state.apiKeys[storageKey];
      if (!existing) {
        this.#audit(state, {
          action: "rotate",
          actorId,
          agentId,
          tenantId: credentialTenantId,
          reason,
          result: "rejected",
          code: "credential_not_found",
        });
        await this.#persist(state);
        return { ok: false, code: "credential_not_found" };
      }

      const { credential, apiKey } = await this.#createCredential(actorId, credentialTenantId);
      state.apiKeys[storageKey] = credential;
      const principalId = await credentialPrincipalId(agentId, credentialTenantId);
      this.#invalidateInvitesCreatedBy(state, principalId);
      this.#audit(state, {
        action: "rotate",
        actorId,
        agentId,
        tenantId: credentialTenantId,
        credentialId: credential.credentialId,
        reason,
        result: "succeeded",
      });
      this.#enqueuePrincipalClosures(state, principalId, "credential_rotated");
      await this.#persist(state);
      await this.#attemptRealtimeClosures(state);
      return { ok: true, credentialId: credential.credentialId, apiKey };
    });
  }

  /** Revoke the named agent's current credential. */
  async revokeApiKey(
    agentId: string,
    actorId: string,
    reason: string,
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<CredentialMutationResult> {
    const credentialTenantId = tenantIdSchema.parse(tenantId);
    return this.#serializeCredentialMutation(async () => {
      const state = await this.#getState();
      const storageKey = credentialStorageKey(agentId, credentialTenantId);
      const existing = state.apiKeys[storageKey];
      if (!existing) {
        this.#audit(state, {
          action: "revoke",
          actorId,
          agentId,
          tenantId: credentialTenantId,
          reason,
          result: "rejected",
          code: "credential_not_found",
        });
        await this.#persist(state);
        return { ok: false, code: "credential_not_found" };
      }

      delete state.apiKeys[storageKey];
      const principalId = await credentialPrincipalId(agentId, credentialTenantId);
      this.#invalidateInvitesCreatedBy(state, principalId);
      this.#audit(state, {
        action: "revoke",
        actorId,
        agentId,
        tenantId: credentialTenantId,
        credentialId: existing.credentialId,
        reason,
        result: "succeeded",
      });
      this.#enqueuePrincipalClosures(state, principalId, "credential_revoked");
      await this.#persist(state);
      await this.#attemptRealtimeClosures(state);
      return { ok: true, credentialId: existing.credentialId };
    });
  }

  async listCredentialAudit(cursor = 0, limit = CREDENTIAL_AUDIT_PAGE_LIMIT): Promise<CredentialAuditPage> {
    const state = await this.#getState();
    const safeCursor = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
    const safeLimit = Math.min(
      Number.isSafeInteger(limit) && limit > 0 ? limit : CREDENTIAL_AUDIT_PAGE_LIMIT,
      CREDENTIAL_AUDIT_PAGE_LIMIT,
    );
    const newestFirst = [...state.credentialAudit].reverse();
    const events = newestFirst.slice(safeCursor, safeCursor + safeLimit);
    const next = safeCursor + events.length;
    return {
      events: structuredClone(events),
      ...(next < newestFirst.length ? { nextCursor: next } : {}),
    };
  }

  /**
   * Compares `presentedKey` against `agentId`'s stored salted hash.
   * Returns `false` (never throws) for an agent with no minted key, so
   * callers can treat "unknown agent" and "wrong key" identically -- a
   * caller must never be able to distinguish the two from the response.
   */
  async validateApiKey(
    agentId: string,
    presentedKey: string,
    tenantId: TenantId = LEGACY_TENANT_ID,
  ): Promise<boolean> {
    const credentialTenantId = tenantIdSchema.parse(tenantId);
    const state = await this.#getState();
    const credential = state.apiKeys[credentialStorageKey(agentId, credentialTenantId)];
    if (!credential || credential.tenantId !== credentialTenantId) return false;
    const candidateHash = await hashKey(base64UrlToBytes(credential.salt), presentedKey);
    return timingSafeEqual(candidateHash, credential.hash);
  }
}
