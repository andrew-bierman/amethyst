import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LEGACY_TENANT_ID } from "../../src/auth/tenant.ts";
import {
  BROWSER_INVITE_LIMIT,
  BROWSER_INVITES_PER_DOCUMENT_LIMIT,
  BROWSER_SESSION_LIMIT,
  BROWSER_SESSIONS_PER_SPONSOR_LIMIT,
  CREDENTIAL_AUDIT_LIMIT,
  type CredentialAuditEvent,
  STORAGE_KEY,
} from "../../src/durable-objects/registry-do.ts";

let counter = 0;

/** A fresh registry-DO name per test, so tests never share persisted DO storage. */
function freshRegistry() {
  counter += 1;
  return env.REGISTRY_DO.getByName(`test-registry-${counter}`);
}

async function mint(registry: ReturnType<typeof freshRegistry>, agentId: string) {
  const result = await registry.mintApiKey(agentId, "test-operator", "test setup");
  if (!result.ok || !result.apiKey) throw new Error("credential mint failed");
  return result.apiKey;
}

describe("RegistryDurableObject (U7 gap-resolution)", () => {
  it("reconciles every persisted per-document realtime closure independently", async () => {
    const registry = freshRegistry();
    const principalId = `closure-agent-${counter}`;
    const docs = [`closure-a-${counter}`, `closure-b-${counter}`];
    for (const docId of docs) {
      await env.DOCUMENT_COORDINATOR_DO.getByName(docId).initializeDocument("Closure", principalId);
    }
    await runInDurableObject(registry, async (_instance, state) => {
      const stored = (await state.storage.get(STORAGE_KEY)) as Record<string, unknown> | undefined;
      const base = stored ?? {
        documents: {},
        collaborators: {},
        apiKeys: {},
        credentialAudit: [],
        browserInvites: {},
        browserSessions: {},
        browserAudit: [],
      };
      base.realtimeClosures = Object.fromEntries(
        docs.map((docId) => [
          docId,
          { principalId, docId, reason: "credential_revoked", createdAt: Date.now() },
        ]),
      );
      await state.storage.put(STORAGE_KEY, base);
    });

    await evictDurableObject(registry);
    await runInDurableObject(registry, async (instance) => {
      await instance.alarm();
    });
    await runInDurableObject(registry, async (_instance, state) => {
      const stored = (await state.storage.get(STORAGE_KEY)) as {
        realtimeClosures: Record<string, unknown>;
      };
      expect(stored.realtimeClosures).toEqual({});
    });
  });

  describe("browser credential retention", () => {
    it("migrates legacy browser invitations into the reserved tenant", async () => {
      const registry = freshRegistry();
      const docId = `legacy-browser-${counter}`;
      await env.DOCUMENT_COORDINATOR_DO.getByName(docId).initializeDocument("Legacy", "owner");
      const invite = await registry.createBrowserInvite(
        docId,
        "person",
        "viewer",
        Date.now() + 60_000,
        "owner",
        "local",
      );
      if (!invite.ok) throw new Error("invite setup failed");
      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          browserInvites: Record<string, { tenantId?: string }>;
        };
        const inviteId = invite.inviteToken.split(".", 1)[0]!;
        delete stored.browserInvites[inviteId]!.tenantId;
        await state.storage.put(STORAGE_KEY, stored);
      });

      await evictDurableObject(registry);
      const exchange = await registry.exchangeBrowserInvite(invite.inviteToken, "local", Date.now() + 60_000);
      expect(exchange).toMatchObject({ ok: true, tenantId: LEGACY_TENANT_ID });
    });

    it("retries idempotently after a post-coordinator grant failure", async () => {
      const registry = freshRegistry();
      const docId = `retry-doc-${counter}`;
      await env.DOCUMENT_COORDINATOR_DO.getByName(docId).initializeDocument("Retry", "owner");
      const invite = await registry.createBrowserInvite(
        docId,
        "person",
        "viewer",
        Date.now() + 60_000,
        "owner",
        "local",
      );
      if (!invite.ok) throw new Error("invite setup failed");
      const failed = await registry.exchangeBrowserInvite(
        invite.inviteToken,
        "local",
        Date.now() + 60_000,
        "after_coordinator_grant",
      );
      expect(failed).toEqual({ ok: false, code: "retryable_exchange" });
      const browserPrincipal = `browser:${invite.inviteToken.split(".", 1)[0]}`;
      expect(
        (await env.DOCUMENT_COORDINATOR_DO.getByName(docId).getMetadata("owner")).collaborators,
      ).not.toContain(browserPrincipal);
      const compensationEvents = await env.DOCUMENT_COORDINATOR_DO.getByName(docId).readDocumentEvents(
        0,
        "owner",
      );
      expect(
        compensationEvents.status === "events"
          ? compensationEvents.events.map((event) => event.operation)
          : [],
      ).toEqual(["collaborator_added", "browser_grant_compensated"]);
      const retried = await registry.exchangeBrowserInvite(invite.inviteToken, "local", Date.now() + 60_000);
      expect(retried.ok).toBe(true);
    });

    it("retains pending cleanup through expiry and reconciles it by alarm", async () => {
      const registry = freshRegistry();
      const docId = `cleanup-doc-${counter}`;
      await env.DOCUMENT_COORDINATOR_DO.getByName(docId).initializeDocument("Cleanup", "owner");
      const invite = await registry.createBrowserInvite(
        docId,
        "person",
        "viewer",
        Date.now() + 60_000,
        "owner",
        "local",
      );
      if (!invite.ok) throw new Error("invite setup failed");
      expect(
        await registry.exchangeBrowserInvite(
          invite.inviteToken,
          "local",
          Date.now() + 60_000,
          "after_grant_and_compensation_failure",
        ),
      ).toEqual({ ok: false, code: "retryable_exchange" });
      const browserPrincipal = `browser:${invite.inviteToken.split(".", 1)[0]}`;
      expect(
        (await env.DOCUMENT_COORDINATOR_DO.getByName(docId).getMetadata("owner")).collaborators,
      ).toContain(browserPrincipal);
      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          browserInvites: Record<string, { expiresAt: number }>;
        };
        stored.browserInvites[invite.inviteToken.split(".", 1)[0]!]!.expiresAt = 0;
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(registry);
      await runDurableObjectAlarm(registry);
      expect(
        (await env.DOCUMENT_COORDINATOR_DO.getByName(docId).getMetadata("owner")).collaborators,
      ).not.toContain(browserPrincipal);
      expect((await registry.browserStateCounts()).invites).toBe(0);
    });

    it("isolates active invite quota so one document cannot exhaust onboarding for another", async () => {
      const registry = freshRegistry();
      const future = Date.now() + 60_000;
      for (let index = 0; index < BROWSER_INVITES_PER_DOCUMENT_LIMIT; index += 1) {
        expect(
          (
            await registry.createBrowserInvite(
              "noisy-doc",
              `person-${index}`,
              "viewer",
              future,
              "owner",
              "local",
            )
          ).ok,
        ).toBe(true);
      }
      expect(
        await registry.createBrowserInvite("noisy-doc", "overflow", "viewer", future, "owner", "local"),
      ).toEqual({ ok: false, code: "capacity_exceeded" });
      expect(
        (await registry.createBrowserInvite("healthy-doc", "person", "viewer", future, "owner", "local")).ok,
      ).toBe(true);
      for (let index = 1; index < BROWSER_INVITES_PER_DOCUMENT_LIMIT; index += 1) {
        expect(
          (
            await registry.createBrowserInvite(
              "healthy-doc",
              `healthy-${index}`,
              "viewer",
              future,
              "owner",
              "local",
            )
          ).ok,
        ).toBe(true);
      }
      expect(
        await registry.createBrowserInvite("third-doc", "blocked", "viewer", future, "owner", "local"),
      ).toEqual({ ok: false, code: "capacity_exceeded" });
      expect(
        (await registry.createBrowserInvite("third-doc", "allowed", "viewer", future, "other-owner", "local"))
          .ok,
      ).toBe(true);
    });

    it("invalidates outstanding invites when their creator credential rotates or is revoked", async () => {
      const registry = freshRegistry();
      await registry.mintApiKey("owner", "operator", "setup");
      const future = Date.now() + 60_000;
      const rotatedInvite = await registry.createBrowserInvite(
        "doc",
        "person",
        "viewer",
        future,
        "owner",
        "local",
      );
      if (!rotatedInvite.ok) throw new Error("invite setup failed");
      expect((await registry.rotateApiKey("owner", "operator", "rotate")).ok).toBe(true);
      expect((await registry.exchangeBrowserInvite(rotatedInvite.inviteToken, "local", future)).ok).toBe(
        false,
      );

      const revokedInvite = await registry.createBrowserInvite(
        "doc",
        "person",
        "viewer",
        future,
        "owner",
        "local",
      );
      if (!revokedInvite.ok) throw new Error("invite setup failed");
      expect((await registry.revokeApiKey("owner", "operator", "revoke")).ok).toBe(true);
      expect((await registry.exchangeBrowserInvite(revokedInvite.inviteToken, "local", future)).ok).toBe(
        false,
      );
    });

    it("isolates active session quota by sponsor across documents", async () => {
      const registry = freshRegistry();
      const future = Date.now() + 60_000;
      const blockedDoc = `sponsor-blocked-${counter}`;
      const allowedDoc = `sponsor-allowed-${counter}`;
      await env.DOCUMENT_COORDINATOR_DO.getByName(blockedDoc).initializeDocument("Blocked", "owner");
      await env.DOCUMENT_COORDINATOR_DO.getByName(allowedDoc).initializeDocument("Allowed", "other-owner");
      const blocked = await registry.createBrowserInvite(
        blockedDoc,
        "person",
        "viewer",
        future,
        "owner",
        "local",
      );
      const allowed = await registry.createBrowserInvite(
        allowedDoc,
        "person",
        "viewer",
        future,
        "other-owner",
        "local",
      );
      if (!blocked.ok || !allowed.ok) throw new Error("invite setup failed");
      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as { browserSessions: Record<string, unknown> };
        stored.browserSessions = Object.fromEntries(
          Array.from({ length: BROWSER_SESSIONS_PER_SPONSOR_LIMIT }, (_, index) => [
            `sponsor-session-${index}`,
            {
              sessionId: `sponsor-session-${index}`,
              salt: "AA",
              hash: "AA",
              csrfSalt: "AA",
              csrfHash: "AA",
              principalId: `browser:seed-${index}`,
              docId: `seed-doc-${index}`,
              sponsorId: "owner",
              environment: "local",
              expiresAt: future,
            },
          ]),
        );
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(registry);
      expect((await registry.exchangeBrowserInvite(blocked.inviteToken, "local", future)).ok).toBe(false);
      expect((await registry.exchangeBrowserInvite(allowed.inviteToken, "local", future)).ok).toBe(true);
    });

    it("rejects active saturation and prunes terminal invite records after retention", async () => {
      const registry = freshRegistry();
      const future = Date.now() + 60_000;
      const browserInvites = Object.fromEntries(
        Array.from({ length: BROWSER_INVITE_LIMIT }, (_, index) => [
          `invite-${index}`,
          {
            inviteId: `invite-${index}`,
            salt: "AA",
            hash: "AA",
            docId: "doc-1",
            principalLabel: `person-${index}`,
            role: "viewer",
            environment: "local",
            expiresAt: future,
            createdBy: "owner",
          },
        ]),
      );
      await runInDurableObject(registry, async (_instance, state) => {
        await state.storage.put(STORAGE_KEY, {
          documents: {},
          collaborators: {},
          apiKeys: {},
          credentialAudit: [],
          browserInvites,
          browserSessions: {},
          browserAudit: [],
        });
      });
      await evictDurableObject(registry);
      expect(
        await registry.createBrowserInvite("doc-1", "new-person", "viewer", future, "owner", "local"),
      ).toEqual({ ok: false, code: "capacity_exceeded" });

      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          browserInvites: Record<string, { expiresAt: number }>;
        };
        for (const invite of Object.values(stored.browserInvites)) invite.expiresAt = 0;
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(registry);
      const created = await registry.createBrowserInvite(
        "doc-1",
        "after-prune",
        "viewer",
        future,
        "owner",
        "local",
      );
      expect(created.ok).toBe(true);
      expect(await registry.browserStateCounts()).toMatchObject({ invites: 1, sessions: 0 });
    });

    it("rejects active session saturation and prunes expired sessions", async () => {
      const registry = freshRegistry();
      const future = Date.now() + 60_000;
      await env.DOCUMENT_COORDINATOR_DO.getByName(`retention-doc-${counter}`).initializeDocument(
        "Retention",
        "owner",
      );
      const docId = `retention-doc-${counter}`;
      const invite = await registry.createBrowserInvite(docId, "person", "viewer", future, "owner", "local");
      if (!invite.ok) throw new Error("invite setup failed");
      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as { browserSessions: Record<string, unknown> };
        stored.browserSessions = Object.fromEntries(
          Array.from({ length: BROWSER_SESSION_LIMIT }, (_, index) => [
            `session-${index}`,
            {
              sessionId: `session-${index}`,
              salt: "AA",
              hash: "AA",
              csrfSalt: "AA",
              csrfHash: "AA",
              principalId: `browser:${index}`,
              docId,
              environment: "local",
              expiresAt: future,
            },
          ]),
        );
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(registry);
      expect((await registry.exchangeBrowserInvite(invite.inviteToken, "local", future)).ok).toBe(false);

      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          browserSessions: Record<string, { expiresAt: number }>;
        };
        for (const session of Object.values(stored.browserSessions)) session.expiresAt = 0;
        await state.storage.put(STORAGE_KEY, stored);
      });
      await evictDurableObject(registry);
      expect((await registry.exchangeBrowserInvite(invite.inviteToken, "local", future)).ok).toBe(true);
      expect(await registry.browserStateCounts()).toMatchObject({ sessions: 1 });
    });
  });

  describe("document registry", () => {
    it("hasDocument is false for a docId that was never registered", async () => {
      const registry = freshRegistry();
      expect(await registry.hasDocument("does-not-exist")).toBe(false);
    });

    it("registerDocument makes hasDocument true and records the creator as a collaborator", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "My Document", "agent-a");

      expect(await registry.hasDocument("doc-1")).toBe(true);
      const docs = await registry.listDocuments("agent-a");
      expect(docs).toEqual([{ docId: "doc-1", title: "My Document" }]);
    });

    it("listDocuments returns only documents the given agent collaborates on", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "Doc One", "agent-a");
      await registry.registerDocument("doc-2", "Doc Two", "agent-b");

      expect(await registry.listDocuments("agent-a")).toEqual([{ docId: "doc-1", title: "Doc One" }]);
      expect(await registry.listDocuments("agent-b")).toEqual([{ docId: "doc-2", title: "Doc Two" }]);
      expect(await registry.listDocuments("agent-c")).toEqual([]);
    });

    it("addCollaborator makes the new collaborator's listDocuments include the document", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "Shared Doc", "agent-a");

      expect(await registry.listDocuments("agent-b")).toEqual([]);
      await registry.addCollaborator("doc-1", "agent-b");
      expect(await registry.listDocuments("agent-b")).toEqual([{ docId: "doc-1", title: "Shared Doc" }]);

      // The original collaborator is unaffected.
      expect(await registry.listDocuments("agent-a")).toEqual([{ docId: "doc-1", title: "Shared Doc" }]);
    });

    it("addCollaborator is idempotent -- calling it twice does not duplicate the entry", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "Doc", "agent-a");

      await registry.addCollaborator("doc-1", "agent-b");
      await registry.addCollaborator("doc-1", "agent-b");

      expect(await registry.listDocuments("agent-b")).toEqual([{ docId: "doc-1", title: "Doc" }]);
    });
  });

  describe("API-key credentials (KTD9)", () => {
    it("migrates a live legacy credential without changing its key hash or access", async () => {
      const registry = freshRegistry();
      const rawKey = await mint(registry, "legacy-agent");
      let originalHash = "";
      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          apiKeys: Record<string, { hash: string; tenantId?: string }>;
        };
        originalHash = stored.apiKeys["legacy-agent"]!.hash;
        delete stored.apiKeys["legacy-agent"]!.tenantId;
        await state.storage.put(STORAGE_KEY, stored);
      });

      await evictDurableObject(registry);
      expect(await registry.validateApiKey("legacy-agent", rawKey)).toBe(true);
      await runInDurableObject(registry, async (_instance, state) => {
        const stored = (await state.storage.get(STORAGE_KEY)) as {
          apiKeys: Record<string, { hash: string; tenantId: string }>;
        };
        expect(stored.apiKeys["legacy-agent"]).toMatchObject({
          hash: originalHash,
          tenantId: LEGACY_TENANT_ID,
        });
      });
    });

    it("mintApiKey returns a raw key that validateApiKey then accepts", async () => {
      const registry = freshRegistry();
      const rawKey = await mint(registry, "agent-a");

      expect(typeof rawKey).toBe("string");
      expect(rawKey.length).toBeGreaterThan(20);
      expect(await registry.validateApiKey("agent-a", rawKey)).toBe(true);
    });

    it("validateApiKey rejects a wrong key for a known agent", async () => {
      const registry = freshRegistry();
      await mint(registry, "agent-a");

      expect(await registry.validateApiKey("agent-a", "totally-wrong-key")).toBe(false);
    });

    it("validateApiKey rejects any key for an agent that never had one minted, without throwing", async () => {
      const registry = freshRegistry();
      await expect(registry.validateApiKey("never-minted", "anything")).resolves.toBe(false);
    });

    it("duplicate mint rejects without replacing the live key", async () => {
      const registry = freshRegistry();
      const firstKey = await mint(registry, "agent-a");
      expect(await registry.validateApiKey("agent-a", firstKey)).toBe(true);

      const duplicate = await registry.mintApiKey("agent-a", "test-operator", "duplicate");
      expect(duplicate).toEqual({ ok: false, code: "credential_exists" });
      expect(await registry.validateApiKey("agent-a", firstKey)).toBe(true);
    });

    it("two agents' keys are independent -- one agent's key never validates for another agent", async () => {
      const registry = freshRegistry();
      const keyA = await mint(registry, "agent-a");
      await mint(registry, "agent-b");

      expect(await registry.validateApiKey("agent-b", keyA)).toBe(false);
    });

    it("explicit rotation revokes only the intended credential", async () => {
      const registry = freshRegistry();
      const oldA = await mint(registry, "agent-a");
      const keyB = await mint(registry, "agent-b");

      const rotated = await registry.rotateApiKey("agent-a", "operator-a", "scheduled rotation");
      expect(rotated.ok).toBe(true);
      if (!rotated.ok || !rotated.apiKey) throw new Error("rotation failed");
      expect(await registry.validateApiKey("agent-a", oldA)).toBe(false);
      expect(await registry.validateApiKey("agent-a", rotated.apiKey)).toBe(true);
      expect(await registry.validateApiKey("agent-b", keyB)).toBe(true);
    });

    it("revocation invalidates the key and audit events never contain key material", async () => {
      const registry = freshRegistry();
      const rawKey = await mint(registry, "agent-a");
      const revoked = await registry.revokeApiKey("agent-a", "operator-a", "offboarding");

      expect(revoked.ok).toBe(true);
      expect(await registry.validateApiKey("agent-a", rawKey)).toBe(false);
      const { events: audit } = await registry.listCredentialAudit();
      expect(audit.map((event) => event.action)).toEqual(["revoke", "mint"]);
      expect(audit[0]).toMatchObject({
        actorId: "operator-a",
        agentId: "agent-a",
        reason: "offboarding",
        result: "succeeded",
      });
      expect(JSON.stringify(audit)).not.toContain(rawKey);
    });

    it("serializes a concurrent rotation followed by revocation without resurrecting a key", async () => {
      const registry = freshRegistry();
      await mint(registry, "agent-a");

      const rotation = registry.rotateApiKey("agent-a", "operator-a", "rotate concurrently");
      const revocation = registry.revokeApiKey("agent-a", "operator-b", "revoke concurrently");
      const [rotated, revoked] = await Promise.all([rotation, revocation]);

      expect(rotated.ok).toBe(true);
      expect(revoked.ok).toBe(true);
      if (!rotated.ok || !rotated.apiKey) throw new Error("rotation failed");
      expect(await registry.validateApiKey("agent-a", rotated.apiKey)).toBe(false);
      const { events } = await registry.listCredentialAudit(0, 3);
      expect(events.map((event) => event.action)).toEqual(["revoke", "rotate", "mint"]);
    });

    it("serializes concurrent duplicate mints so exactly one credential becomes live", async () => {
      const registry = freshRegistry();
      const results = await Promise.all([
        registry.mintApiKey("agent-a", "operator-a", "first concurrent mint"),
        registry.mintApiKey("agent-a", "operator-b", "second concurrent mint"),
      ]);

      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, code: "credential_exists" }]);
      const succeeded = results.find((result) => result.ok);
      if (!succeeded?.ok || !succeeded.apiKey) throw new Error("mint failed");
      expect(await registry.validateApiKey("agent-a", succeeded.apiKey)).toBe(true);
    });

    it("returns newest-first bounded audit pages including redacted rejected events", async () => {
      const registry = freshRegistry();
      const rawKey = await mint(registry, "agent-a");
      await registry.mintApiKey("agent-a", "operator-b", "must not overwrite");
      await registry.revokeApiKey("missing-agent", "operator-b", "missing target");

      const firstPage = await registry.listCredentialAudit(0, 2);
      expect(firstPage.events.map((event) => event.action)).toEqual(["revoke", "mint"]);
      expect(firstPage.events.map((event) => event.result)).toEqual(["rejected", "rejected"]);
      expect(firstPage.nextCursor).toBe(2);
      const secondPage = await registry.listCredentialAudit(firstPage.nextCursor, 2);
      expect(secondPage.events).toHaveLength(1);
      expect(secondPage.nextCursor).toBeUndefined();
      expect(JSON.stringify([firstPage, secondPage])).not.toContain(rawKey);
      expect(JSON.stringify([firstPage, secondPage])).not.toContain("hash");
      expect(JSON.stringify([firstPage, secondPage])).not.toContain("salt");
    });

    it("retains only the newest bounded audit window", async () => {
      const registry = freshRegistry();
      await runInDurableObject(registry, async (_instance, state) => {
        const credentialAudit: CredentialAuditEvent[] = Array.from(
          { length: CREDENTIAL_AUDIT_LIMIT },
          (_, index) => ({
            id: `seed-${index}`,
            timestamp: new Date(index).toISOString(),
            action: "mint",
            actorId: "seed-operator",
            agentId: "seed-agent",
            tenantId: LEGACY_TENANT_ID,
            reason: "seed",
            result: "rejected",
            code: "credential_exists",
          }),
        );
        await state.storage.put(STORAGE_KEY, {
          documents: {},
          collaborators: {},
          apiKeys: {},
          credentialAudit,
        });
      });
      await evictDurableObject(registry);

      await registry.revokeApiKey("missing", "operator-a", "newest retained event");
      const first = await registry.listCredentialAudit(0, 1);
      expect(first.events[0]?.reason).toBe("newest retained event");
      const final = await registry.listCredentialAudit(CREDENTIAL_AUDIT_LIMIT - 1, 1);
      expect(final.events[0]?.id).toBe("seed-1");
      expect(final.nextCursor).toBeUndefined();
    });
  });

  describe("beta exercise telemetry", () => {
    it("registers an existing tenant document idempotently and exports an empty evidence record", async () => {
      const registry = freshRegistry();
      await env.DOCUMENT_COORDINATOR_DO.getByName("beta-doc").initializeDocument("Beta", "lead");
      await registry.registerDocument("beta-doc", "Beta", "lead");
      const input = {
        exerciseId: "exercise-1",
        tenantId: LEGACY_TENANT_ID,
        documentId: "beta-doc",
        leadId: "lead",
        startedAt: "2026-07-19T20:00:00.000Z",
      };

      const first = await registry.registerBetaExercise(input, "facilitator-a");
      const replay = await registry.registerBetaExercise(input, "facilitator-b");
      expect(first.ok).toBe(true);
      expect(replay).toEqual(first);
      expect(await registry.getBetaExercise(input.exerciseId)).toMatchObject({
        ...input,
        events: [],
        registeredBy: "facilitator-a",
        technicalActivationCandidate: false,
      });
    });

    it("rejects unknown documents and conflicting exercise associations", async () => {
      const registry = freshRegistry();
      const base = {
        exerciseId: "exercise-1",
        tenantId: LEGACY_TENANT_ID,
        documentId: "missing",
        leadId: "lead",
        startedAt: "2026-07-19T20:00:00.000Z",
      };
      expect(await registry.registerBetaExercise(base, "facilitator")).toEqual({
        ok: false,
        code: "document_not_found",
      });

      await env.DOCUMENT_COORDINATOR_DO.getByName("beta-doc").initializeDocument("Beta", "lead");
      await registry.registerDocument("beta-doc", "Beta", "lead");
      expect(
        await registry.registerBetaExercise({ ...base, documentId: "beta-doc" }, "facilitator"),
      ).toMatchObject({ ok: true });
      expect(
        await registry.registerBetaExercise(
          { ...base, exerciseId: "exercise-2", documentId: "beta-doc" },
          "facilitator",
        ),
      ).toEqual({ ok: false, code: "document_already_registered" });
      expect(
        await registry.registerBetaExercise(
          { ...base, documentId: "beta-doc", leadId: "other" },
          "facilitator",
        ),
      ).toEqual({
        ok: false,
        code: "exercise_conflict",
      });
    });

    it("uses coordinator authority rather than a stale registry projection", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("orphan", "Orphan", "lead");
      const input = {
        exerciseId: "exercise-authority",
        tenantId: LEGACY_TENANT_ID,
        documentId: "orphan",
        leadId: "lead",
        startedAt: "2026-07-19T20:00:00.000Z",
      };
      expect(await registry.registerBetaExercise(input, "facilitator")).toEqual({
        ok: false,
        code: "document_not_found",
      });

      await env.DOCUMENT_COORDINATOR_DO.getByName("authoritative").initializeDocument("Real", "lead");
      expect(
        await registry.registerBetaExercise(
          { ...input, exerciseId: "exercise-real", documentId: "authoritative" },
          "facilitator",
        ),
      ).toMatchObject({ ok: true });
    });

    it("treats prototype-named exercise and document identifiers as ordinary owned keys", async () => {
      const registry = freshRegistry();
      await env.DOCUMENT_COORDINATOR_DO.getByName("constructor").initializeDocument("Prototype", "lead");
      const input = {
        exerciseId: "toString",
        tenantId: LEGACY_TENANT_ID,
        documentId: "constructor",
        leadId: "lead",
        startedAt: "2026-07-19T20:00:00.000Z",
      };
      expect(await registry.getBetaExercise("constructor")).toBeUndefined();
      expect(await registry.registerBetaExercise(input, "facilitator")).toMatchObject({ ok: true });
      expect(await registry.getBetaExercise("toString")).toMatchObject({ exerciseId: "toString" });
    });

    it("deduplicates durable contributions and derives a two-participant, two-surface candidate", async () => {
      const registry = freshRegistry();
      await env.DOCUMENT_COORDINATOR_DO.getByName("activation-doc").initializeDocument("Beta", "lead");
      await registry.registerBetaExercise(
        {
          exerciseId: "activation-exercise",
          tenantId: LEGACY_TENANT_ID,
          documentId: "activation-doc",
          leadId: "lead-label",
          startedAt: "2026-07-19T20:00:00.000Z",
        },
        "facilitator",
      );
      const first = {
        tenantId: LEGACY_TENANT_ID,
        documentId: "activation-doc",
        principalId: "principal-a",
        surface: "web" as const,
        sectionId: "scope",
        documentRevision: 4,
      };
      expect(await registry.recordBetaContribution(first)).toEqual({ recorded: true });
      expect(await registry.recordBetaContribution(first)).toEqual({ recorded: false });
      expect(await registry.getBetaExercise("activation-exercise")).toMatchObject({
        events: [
          expect.objectContaining({
            participantId: expect.stringMatching(/^participant_/),
            surface: first.surface,
            sectionId: first.sectionId,
            documentRevision: first.documentRevision,
          }),
        ],
        technicalActivationCandidate: false,
      });

      expect(
        await registry.recordBetaContribution({
          ...first,
          principalId: "principal-b",
          surface: "mcp",
          documentRevision: 5,
        }),
      ).toEqual({ recorded: true });
      expect(await registry.getBetaExercise("activation-exercise")).toMatchObject({
        technicalActivationCandidate: true,
      });
    });

    it("does not associate unregistered documents or mismatched tenants", async () => {
      const registry = freshRegistry();
      expect(
        await registry.recordBetaContribution({
          tenantId: LEGACY_TENANT_ID,
          documentId: "unregistered",
          principalId: "principal",
          surface: "rest",
          sectionId: "scope",
          documentRevision: 1,
        }),
      ).toEqual({ recorded: false });
    });

    it("deletes exported exercise evidence and releases the document association", async () => {
      const registry = freshRegistry();
      await env.DOCUMENT_COORDINATOR_DO.getByName("deletion-doc").initializeDocument("Beta", "lead");
      const input = {
        exerciseId: "deletion-exercise",
        tenantId: LEGACY_TENANT_ID,
        documentId: "deletion-doc",
        leadId: "lead",
        startedAt: "2026-07-19T20:00:00.000Z",
      };
      expect(await registry.registerBetaExercise(input, "facilitator")).toMatchObject({ ok: true });
      expect(await registry.deleteBetaExercise(input.exerciseId, "operator-a", "retention decision")).toBe(
        true,
      );
      expect(await registry.deleteBetaExercise(input.exerciseId, "operator-a", "retry")).toBe(false);
      expect(await registry.getBetaExercise(input.exerciseId)).toBeUndefined();
      expect(await registry.listBetaDeletionAudit()).toEqual([
        expect.objectContaining({
          exerciseId: input.exerciseId,
          documentId: input.documentId,
          actorId: "operator-a",
          reason: "retention decision",
        }),
      ]);
      expect(
        await registry.registerBetaExercise({ ...input, exerciseId: "replacement-exercise" }, "facilitator"),
      ).toMatchObject({ ok: true });
    });
  });
});
