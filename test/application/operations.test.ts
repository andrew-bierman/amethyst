import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { ApplicationError } from "../../src/application/errors.ts";
import {
  AmethystApplication,
  apiKeyCaller,
  deterministicDocumentId,
} from "../../src/application/operations.ts";
import { LEGACY_TENANT_ID } from "../../src/auth/tenant.ts";
import { ROLE_CAPABILITIES } from "../../src/contracts/operations.ts";
import type { Env } from "../../src/types.ts";
import { expectRejection } from "../support/expect-rejection.ts";

let sequence = 0;
function caller(label: string) {
  sequence += 1;
  return apiKeyCaller(`${label}-${sequence}`);
}

function createInput(title: string) {
  sequence += 1;
  return { title, operationId: `create-${sequence}` };
}

describe("transport-neutral application operations", () => {
  it("corroborates applied edits for registered beta exercises", async () => {
    const app = new AmethystApplication(env);
    const owner = apiKeyCaller(`beta-owner-${sequence++}`, LEGACY_TENANT_ID, undefined, "sdk");
    const doc = await app.createDocument(createInput("Measured collaboration"), owner);
    const section = await app.createSection({ docId: doc.docId, title: "Scope" }, owner);
    const registry = env.REGISTRY_DO.getByName("global");
    await registry.registerBetaExercise(
      {
        exerciseId: `app-exercise-${sequence++}`,
        tenantId: owner.tenantId,
        documentId: doc.docId,
        leadId: "lead-label",
        startedAt: "2026-07-19T20:00:00.000Z",
      },
      "facilitator",
    );
    const baseline = await app.readSection({ docId: doc.docId, sectionId: section.sectionId }, owner);
    await app.updateSection(
      {
        docId: doc.docId,
        sectionId: section.sectionId,
        markdown: "# Durable contribution",
        baseVersion: baseline.baseVersion,
      },
      owner,
    );

    const exercise = await registry.getBetaExercise(`app-exercise-${sequence - 1}`);
    expect(exercise?.events).toEqual([
      expect.objectContaining({
        participantId: expect.stringMatching(/^participant_/),
        surface: "sdk",
        sectionId: section.sectionId,
      }),
    ]);
  });

  it("keeps an applied edit successful when corroborative telemetry fails", async () => {
    const app = new AmethystApplication(env);
    const owner = apiKeyCaller(
      `beta-failure-owner-${sequence++}`,
      LEGACY_TENANT_ID,
      "telemetry-request",
      "rest",
    );
    const doc = await app.createDocument(createInput("Telemetry isolation"), owner);
    const section = await app.createSection({ docId: doc.docId, title: "Scope" }, owner);
    const baseline = await app.readSection({ docId: doc.docId, sectionId: section.sectionId }, owner);
    const registry = env.REGISTRY_DO.getByName("global");
    const registryLookup = vi.spyOn(env.REGISTRY_DO, "getByName").mockReturnValue(registry);
    const capture = vi.spyOn(registry, "recordBetaContribution").mockRejectedValueOnce(new Error("offline"));
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const result = await app.updateSection(
        {
          docId: doc.docId,
          sectionId: section.sectionId,
          markdown: "Persist despite telemetry",
          baseVersion: baseline.baseVersion,
        },
        owner,
      );
      expect(result.status).toBe("applied");
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "beta.telemetry_capture",
          outcome: "failed",
          requestId: "telemetry-request",
        }),
      );
    } finally {
      capture.mockRestore();
      registryLookup.mockRestore();
      info.mockRestore();
    }
  });

  it("fails document mutations closed while preserving reads and access reduction", async () => {
    const owner = caller("kill-switch-owner");
    const collaborator = caller("kill-switch-collaborator");
    const enabled = new AmethystApplication(env);
    const doc = await enabled.createDocument(createInput("Emergency controls"), owner);
    const section = await enabled.createSection({ docId: doc.docId, title: "Scope" }, owner);
    await enabled.addCollaborator(
      { docId: doc.docId, agentId: collaborator.principalId, role: "editor" },
      owner,
    );
    await enabled.claimSection({ docId: doc.docId, sectionId: section.sectionId }, collaborator);

    const disabled = new AmethystApplication({ ...env, WRITE_ENABLED: "false" });
    const current = await disabled.readSection({ docId: doc.docId, sectionId: section.sectionId }, owner);
    const blockedMutations = [
      () => disabled.createDocument(createInput("blocked create"), owner),
      () => disabled.createBrowserInvite({ docId: doc.docId, principalId: "blocked-browser" }, owner),
      () => disabled.addCollaborator({ docId: doc.docId, agentId: "blocked-agent" }, owner),
      () =>
        disabled.transferOwnership({ docId: doc.docId, newOwnerAgentId: collaborator.principalId }, owner),
      () => disabled.createSection({ docId: doc.docId, title: "Blocked" }, owner),
      () =>
        disabled.updateSection(
          {
            docId: doc.docId,
            sectionId: section.sectionId,
            markdown: "must not land",
            baseVersion: current.baseVersion,
          },
          owner,
        ),
      () => disabled.deleteSection({ docId: doc.docId, sectionId: section.sectionId }, owner),
      () => disabled.claimSection({ docId: doc.docId, sectionId: section.sectionId }, owner),
      () => disabled.heartbeat({ docId: doc.docId }, owner),
    ];
    for (const mutation of blockedMutations) {
      const blocked = await expectRejection(mutation());
      expect(blocked).toMatchObject({ category: "service_unavailable", retryable: true });
    }
    expect(await disabled.getDocumentMetadata({ docId: doc.docId }, owner)).toMatchObject({
      title: "Emergency controls",
    });

    await disabled.releaseSection({ docId: doc.docId, sectionId: section.sectionId }, collaborator);
    await disabled.removeCollaborator({ docId: doc.docId, agentId: collaborator.principalId }, owner);
    expect(await disabled.listDocuments(collaborator)).toEqual([]);
  });

  it("fails application switches closed when internal callers omit configuration", async () => {
    const incomplete = new AmethystApplication({ ...env, WRITE_ENABLED: undefined } as unknown as Env);
    const blocked = await expectRejection(
      incomplete.createDocument(createInput("missing switch"), caller("owner")),
    );
    expect(blocked).toMatchObject({ category: "service_unavailable", retryable: true });
  });

  it("publishes an explicit owner/editor/viewer capability matrix", () => {
    expect(ROLE_CAPABILITIES.owner).toContain("document:administer");
    expect(ROLE_CAPABILITIES.editor).toContain("section:edit");
    expect(ROLE_CAPABILITIES.editor).not.toContain("section:administer");
    expect(ROLE_CAPABILITIES.viewer).toEqual(["document:read", "section:read"]);
  });

  it("isolates identical principal labels across tenants before collaborator authorization", async () => {
    const app = new AmethystApplication(env);
    const alpha = apiKeyCaller("shared-subject", "tenant-alpha");
    const beta = apiKeyCaller("shared-subject", "tenant-beta");
    const alphaDoc = await app.createDocument(
      { title: "Alpha", operationId: `tenant-alpha-${sequence++}` },
      alpha,
    );
    const betaDoc = await app.createDocument(
      { title: "Beta", operationId: `tenant-beta-${sequence++}` },
      beta,
    );

    expect(alphaDoc.docId).not.toBe(betaDoc.docId);
    expect(await app.listDocuments(alpha)).toEqual([alphaDoc]);
    expect(await app.listDocuments(beta)).toEqual([betaDoc]);

    const crossTenant = await expectRejection(app.getDocumentMetadata({ docId: betaDoc.docId }, alpha));
    const nonexistent = await expectRejection(app.getDocumentMetadata({ docId: "unknown-document" }, alpha));
    expect(crossTenant).toMatchObject({ category: "resource_not_found" });
    expect(nonexistent).toMatchObject({ category: "resource_not_found" });
  });

  it("enforces roles at the coordinator for every transport caller", async () => {
    const app = new AmethystApplication(env);
    const owner = caller("owner");
    const editor = caller("editor");
    const viewer = caller("viewer");
    const doc = await app.createDocument(createInput("Role contract"), owner);
    const section = await app.createSection({ docId: doc.docId, title: "Scope" }, owner);
    await app.addCollaborator({ docId: doc.docId, agentId: editor.principalId, role: "editor" }, owner);
    await app.addCollaborator({ docId: doc.docId, agentId: viewer.principalId, role: "viewer" }, owner);
    const ownerGrant = await expectRejection(
      app.addCollaborator({ docId: doc.docId, agentId: "second-owner", role: "owner" }, owner),
    );
    expect(ownerGrant).toMatchObject({ category: "invalid_request" });
    const coordinatorOwnerGrant = await expectRejection(
      env.DOCUMENT_COORDINATOR_DO.getByName(doc.docId).addCollaborator(
        "second-owner",
        owner.principalId,
        "owner",
      ),
    );
    expect(coordinatorOwnerGrant.name).toBe("InvalidRoleAssignmentError");

    const baseline = await app.readSection({ docId: doc.docId, sectionId: section.sectionId }, editor);
    await app.updateSection(
      {
        docId: doc.docId,
        sectionId: section.sectionId,
        markdown: "Repository-grounded estimate.",
        baseVersion: baseline.baseVersion,
      },
      editor,
    );
    expect((await app.readSection({ docId: doc.docId, sectionId: section.sectionId }, viewer)).markdown).toBe(
      "Repository-grounded estimate.",
    );

    const viewerWrite = await expectRejection(
      app.updateSection(
        {
          docId: doc.docId,
          sectionId: section.sectionId,
          markdown: "not allowed",
          baseVersion: baseline.baseVersion,
        },
        viewer,
      ),
    );
    expect(viewerWrite).toMatchObject({ category: "resource_not_found" });
    const editorStructure = await expectRejection(
      app.createSection({ docId: doc.docId, title: "Owner-only structure" }, editor),
    );
    expect(editorStructure).toMatchObject({ category: "resource_not_found" });
  });

  it("protects the last owner and requires explicit transfer", async () => {
    const app = new AmethystApplication(env);
    const owner = caller("owner");
    const successor = caller("successor");
    const doc = await app.createDocument(createInput("Ownership"), owner);
    await app.addCollaborator({ docId: doc.docId, agentId: successor.principalId, role: "editor" }, owner);
    const removal = await expectRejection(
      app.removeCollaborator({ docId: doc.docId, agentId: owner.principalId }, owner),
    );
    expect(removal).toMatchObject({ category: "conflict" });

    await app.transferOwnership({ docId: doc.docId, newOwnerAgentId: successor.principalId }, owner);
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(doc.docId);
    expect(await coordinator.getRole(successor.principalId)).toBe("owner");
    expect(await coordinator.getRole(owner.principalId)).toBe("editor");
    await app.removeCollaborator({ docId: doc.docId, agentId: owner.principalId }, successor);
    expect(await app.listDocuments(owner)).toEqual([]);
  });

  it("rejects malformed inputs before routing to a content Durable Object", async () => {
    const app = new AmethystApplication(env);
    const sectionSpy = vi.spyOn(env.SECTION_DO, "getByName");
    try {
      const error = await expectRejection(
        app.readSection({ docId: "spaces are invalid", sectionId: "section" }, caller("reader")),
      );
      expect(error).toBeInstanceOf(ApplicationError);
      expect(error).toMatchObject({ category: "invalid_request" });
      expect(sectionSpy).not.toHaveBeenCalled();
    } finally {
      sectionSpy.mockRestore();
    }
  });

  it("collapses unknown and unauthorized resources to the same public error", async () => {
    const app = new AmethystApplication(env);
    const owner = caller("owner");
    const outsider = caller("outsider");
    const doc = await app.createDocument(createInput("Private"), owner);
    const unknown = await expectRejection(app.getDocumentMetadata({ docId: "unknown-document" }, outsider));
    const forbidden = await expectRejection(app.getDocumentMetadata({ docId: doc.docId }, outsider));
    expect(unknown).toMatchObject({ category: "resource_not_found", message: forbidden.message });
  });

  it("filters and repairs stale registry discovery without granting access", async () => {
    const app = new AmethystApplication(env);
    const owner = caller("owner");
    const removed = caller("removed");
    const doc = await app.createDocument(createInput("Projection"), owner);
    await app.addCollaborator({ docId: doc.docId, agentId: removed.principalId }, owner);
    await env.DOCUMENT_COORDINATOR_DO.getByName(doc.docId).removeCollaborator(
      removed.principalId,
      owner.principalId,
    );

    expect(await app.listDocuments(removed)).toEqual([]);
    expect(await env.REGISTRY_DO.getByName("global").listDocuments(removed.principalId)).toEqual([]);
  });

  it("preserves discovery projection and returns internal error on transient coordinator failure", async () => {
    const app = new AmethystApplication(env);
    const owner = caller("owner");
    const doc = await app.createDocument(createInput("Transient"), owner);
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(doc.docId);
    const getByName = vi.spyOn(env.DOCUMENT_COORDINATOR_DO, "getByName").mockReturnValue(coordinator);
    const metadata = vi
      .spyOn(coordinator, "getMetadata")
      .mockRejectedValueOnce(new Error("temporary RPC failure"));
    try {
      const failure = await expectRejection(app.listDocuments(owner));
      expect(failure).toMatchObject({ category: "internal" });
      expect(await env.REGISTRY_DO.getByName("global").listDocuments(owner.principalId)).toEqual([doc]);
    } finally {
      metadata.mockRestore();
      getByName.mockRestore();
    }
  });

  it("replays create with the same operation id after projection failure", async () => {
    const app = new AmethystApplication(env);
    const owner = caller("owner");
    const input = createInput("Replayable");
    // Fault boundary: coordinator commit succeeded, then the process died
    // before the registry projection write. Seed precisely that durable state.
    const docId = await deterministicDocumentId(owner.principalId, input.operationId);
    await env.DOCUMENT_COORDINATOR_DO.getByName(docId).initializeDocument(input.title, owner.principalId);
    expect(await env.REGISTRY_DO.getByName("global").listDocuments(owner.principalId)).toEqual([]);

    const retried = await app.createDocument(input, owner);
    const replayed = await app.createDocument(input, owner);
    expect(replayed).toEqual(retried);
    expect(retried.docId).toBe(docId);
    expect(await app.listDocuments(owner)).toEqual([retried]);
  });

  it("checks section existence at the coordinator before diff or subscription routing", async () => {
    const app = new AmethystApplication(env);
    const owner = caller("owner");
    const doc = await app.createDocument(createInput("Routing gate"), owner);
    const sectionLookup = vi.spyOn(env.SECTION_DO, "getByName");
    try {
      const diff = await expectRejection(
        app.getDiffSince({ docId: doc.docId, sectionId: "missing", baseVersion: "version" }, owner),
      );
      const subscription = await expectRejection(
        app.subscribe({ docId: doc.docId, sectionId: "missing" }, owner),
      );
      expect(diff).toMatchObject({ category: "resource_not_found" });
      expect(subscription).toMatchObject({ category: "resource_not_found" });
      expect(sectionLookup).not.toHaveBeenCalled();
    } finally {
      sectionLookup.mockRestore();
    }
  });
});
