import { isHumanSubject } from "../auth/human-subject.ts";
import { tenantRoles } from "../auth/permissions.ts";
import { LEGACY_TENANT_ID, type TenantId } from "../auth/tenant.ts";
import {
  addCollaboratorInputSchema,
  type CallerContext,
  createBrowserInviteInputSchema,
  createDocumentInputSchema,
  createSectionInputSchema,
  diffSinceInputSchema,
  documentEventsInputSchema,
  documentIdInputSchema,
  removeCollaboratorInputSchema,
  sectionIdInputSchema,
  tenantAgentCredentialInputSchema,
  transferOwnershipInputSchema,
  updateSectionInputSchema,
} from "../contracts/operations.ts";
import type { DocumentEventBatch } from "../durable-objects/document-coordinator-do.ts";
import type { DocumentRegistryEntry } from "../durable-objects/registry-do.ts";
import type { ChangeNotification } from "../durable-objects/section-do.ts";
import { sectionDoName } from "../durable-objects/section-routing.ts";
import { logBetaTelemetryCaptureFailure } from "../observability.ts";
import { bytesToBase64Url } from "../shared/base64.ts";
import type { Env } from "../types.ts";
import { ApplicationError, executeApplicationOperation } from "./errors.ts";

const REGISTRY_NAME = "global";

export interface CreatedDocument {
  docId: string;
  title: string;
}

export interface TenantAgentCredentialResult {
  tenantId: TenantId;
  agentId: string;
  credentialId: string;
  apiKey?: string;
}

/**
 * Transport-neutral use cases. All protected-resource authorization is
 * decided by the document coordinator; the registry is only a repairable
 * discovery projection and is never consulted to grant access.
 */
export class AmethystApplication {
  constructor(private readonly env: Env) {}

  #requireWritesEnabled(): void {
    if (this.env.WRITE_ENABLED !== "true") {
      throw new ApplicationError("service_unavailable", "Document writes are temporarily disabled.", true);
    }
  }

  #requireMintingEnabled(): void {
    if (this.env.MINTING_ENABLED !== "true") {
      throw new ApplicationError("service_unavailable", "Credential issuance is temporarily disabled.", true);
    }
  }

  #requireRealtimeEnabled(): void {
    if (this.env.REALTIME_ENABLED !== "true") {
      throw new ApplicationError(
        "service_unavailable",
        "Realtime connections are temporarily disabled.",
        true,
      );
    }
  }

  async #manageAgentCredential(
    action: "mint" | "rotate" | "revoke",
    input: unknown,
    caller: CallerContext,
  ): Promise<TenantAgentCredentialResult> {
    return executeApplicationOperation(async () => {
      if (action !== "revoke") this.#requireMintingEnabled();
      const { agentId, reason } = tenantAgentCredentialInputSchema.parse(input);
      const permission = action === "mint" ? "create" : action;
      const role = caller.tenantRole ? tenantRoles[caller.tenantRole] : undefined;
      if (
        caller.authentication !== "human-session" ||
        !role?.authorize({ agentCredential: [permission] }).success
      ) {
        throw new ApplicationError("forbidden", "Tenant administrator permission is required.");
      }
      // Agent labels share a principal namespace with people and browser
      // identities, so those identifiers can never be issued a key. Revocation
      // stays open so a reserved label that already holds a key can be cleaned up.
      if (
        action !== "revoke" &&
        (agentId.startsWith("browser:") || (await isHumanSubject(this.env, agentId)))
      ) {
        throw new ApplicationError("invalid_request", "This agent identifier is reserved.");
      }
      const registry = this.env.REGISTRY_DO.getByName(REGISTRY_NAME);
      const result =
        action === "mint"
          ? await registry.mintApiKey(agentId, caller.principalId, reason, caller.tenantId)
          : action === "rotate"
            ? await registry.rotateApiKey(agentId, caller.principalId, reason, caller.tenantId)
            : await registry.revokeApiKey(agentId, caller.principalId, reason, caller.tenantId);
      if (!result.ok) {
        throw new ApplicationError(
          result.code === "credential_exists" ? "conflict" : "resource_not_found",
          result.code === "credential_exists"
            ? "A live credential already exists."
            : "The requested resource was not found.",
        );
      }
      return { tenantId: caller.tenantId, agentId, ...result };
    });
  }

  mintTenantAgentCredential(input: unknown, caller: CallerContext) {
    return this.#manageAgentCredential("mint", input, caller);
  }

  rotateTenantAgentCredential(input: unknown, caller: CallerContext) {
    return this.#manageAgentCredential("rotate", input, caller);
  }

  revokeTenantAgentCredential(input: unknown, caller: CallerContext) {
    return this.#manageAgentCredential("revoke", input, caller);
  }

  async #document(docId: string, caller: CallerContext) {
    const coordinator = this.env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    if ((await coordinator.getTenantId()) !== caller.tenantId) {
      throw new ApplicationError("resource_not_found", "The requested resource was not found.");
    }
    return coordinator;
  }

  getDocumentEvents(input: unknown, caller: CallerContext): Promise<DocumentEventBatch> {
    return executeApplicationOperation(async () => {
      this.#requireRealtimeEnabled();
      const { docId, afterCursor } = documentEventsInputSchema.parse(input);
      if (!(await this.env.REGISTRY_DO.getByName(REGISTRY_NAME).hasDocument(docId))) {
        throw new ApplicationError("resource_not_found", "The requested resource was not found.");
      }
      return (await this.#document(docId, caller)).readDocumentEvents(afterCursor, caller.principalId);
    });
  }

  createBrowserInvite(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId, principalId, role, expiresInSeconds } = createBrowserInviteInputSchema.parse(input);
      const coordinator = await this.#document(docId, caller);
      const callerRole = await coordinator.getRole(caller.principalId);
      if (callerRole !== "owner") {
        throw new ApplicationError("resource_not_found", "The requested resource was not found.");
      }
      const registry = this.env.REGISTRY_DO.getByName(REGISTRY_NAME);
      const result = await registry.createBrowserInvite(
        docId,
        principalId,
        role,
        Date.now() + expiresInSeconds * 1000,
        caller.principalId,
        this.env.AMETHYST_ENV,
        caller.tenantId,
      );
      if (!result.ok) {
        throw new ApplicationError("limit_exceeded", "Browser credential capacity is exhausted.");
      }
      return { inviteToken: result.inviteToken, expiresAt: result.expiresAt };
    });
  }

  createDocument(input: unknown, caller: CallerContext): Promise<CreatedDocument> {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { title, operationId } = createDocumentInputSchema.parse(input);
      const docId = await deterministicDocumentId(caller.principalId, operationId, caller.tenantId);
      const coordinator = this.env.DOCUMENT_COORDINATOR_DO.getByName(docId);
      await coordinator.initializeDocument(title, caller.principalId, caller.tenantId);
      // Coordinator authority is committed first. Replaying this idempotent
      // projection write repairs an interrupted create flow.
      await this.env.REGISTRY_DO.getByName(REGISTRY_NAME).registerDocument(
        docId,
        title,
        caller.principalId,
        caller.tenantId,
      );
      return { docId, title };
    });
  }

  listDocuments(caller: CallerContext): Promise<DocumentRegistryEntry[]> {
    return executeApplicationOperation(async () => {
      const registry = this.env.REGISTRY_DO.getByName(REGISTRY_NAME);
      const candidates = await registry.listDocuments(caller.principalId, caller.tenantId);
      const authorized: DocumentRegistryEntry[] = [];
      for (const candidate of candidates) {
        const coordinator = await this.#document(candidate.docId, caller);
        try {
          const metadata = await coordinator.getMetadata(caller.principalId);
          authorized.push({ docId: candidate.docId, title: metadata.title });
          if (metadata.title !== candidate.title) {
            await registry.registerDocument(
              candidate.docId,
              metadata.title,
              caller.principalId,
              caller.tenantId,
            );
          }
        } catch (error) {
          const name = error instanceof Error ? error.name : "";
          if (!["NotCollaboratorError", "InsufficientCapabilityError"].includes(name)) throw error;
          // Stale discovery data cannot grant visibility. Repair is
          // deterministic and safe to replay.
          await registry.removeCollaborator(candidate.docId, caller.principalId);
        }
      }
      return authorized;
    });
  }

  getDocumentMetadata(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      const { docId } = documentIdInputSchema.parse(input);
      return (await this.#document(docId, caller)).getMetadata(caller.principalId);
    });
  }

  getMarkdownProjection(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      const { docId } = documentIdInputSchema.parse(input);
      return (await this.#document(docId, caller)).getMarkdownProjection(caller.principalId);
    });
  }

  addCollaborator(input: unknown, caller: CallerContext): Promise<void> {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId, agentId, role } = addCollaboratorInputSchema.parse(input);
      const coordinator = await this.#document(docId, caller);
      await coordinator.addCollaborator(agentId, caller.principalId, role);
      await this.env.REGISTRY_DO.getByName(REGISTRY_NAME).addCollaborator(docId, agentId);
    });
  }

  removeCollaborator(input: unknown, caller: CallerContext): Promise<void> {
    return executeApplicationOperation(async () => {
      const { docId, agentId } = removeCollaboratorInputSchema.parse(input);
      await (await this.#document(docId, caller)).removeCollaborator(agentId, caller.principalId);
      const registry = this.env.REGISTRY_DO.getByName(REGISTRY_NAME);
      await registry.removeCollaborator(docId, agentId);
      if (agentId.startsWith("browser:")) {
        await registry.revokeBrowserSessionsForPrincipal(docId, agentId, caller.principalId);
      }
    });
  }

  transferOwnership(input: unknown, caller: CallerContext): Promise<void> {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId, newOwnerAgentId } = transferOwnershipInputSchema.parse(input);
      await (await this.#document(docId, caller)).transferOwnership(newOwnerAgentId, caller.principalId);
    });
  }

  listSections(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      const { docId } = documentIdInputSchema.parse(input);
      return (await this.#document(docId, caller)).listSections(caller.principalId);
    });
  }

  readSection(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      const { docId, sectionId } = sectionIdInputSchema.parse(input);
      return (await this.#document(docId, caller)).getSectionContent(sectionId, caller.principalId);
    });
  }

  createSection(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId, title, afterSectionId } = createSectionInputSchema.parse(input);
      const created = await (await this.#document(docId, caller)).createSection(
        title,
        afterSectionId,
        caller.principalId,
      );
      return created;
    });
  }

  updateSection(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId, sectionId, markdown, baseVersion } = updateSectionInputSchema.parse(input);
      const coordinator = await this.#document(docId, caller);
      const result = await coordinator.updateSectionContent(
        sectionId,
        markdown,
        baseVersion,
        caller.principalId,
        caller.requestId,
      );
      if (result.status === "applied") {
        try {
          await this.env.REGISTRY_DO.getByName(REGISTRY_NAME).recordBetaContribution({
            tenantId: caller.tenantId,
            documentId: docId,
            principalId: caller.principalId,
            surface: caller.surface ?? "rest",
            sectionId,
            documentRevision: await coordinator.getEventCursor(caller.principalId),
          });
        } catch {
          // Corroborative evidence must never turn a persisted edit into an
          // apparent failure that callers may retry.
          logBetaTelemetryCaptureFailure(caller.requestId);
        }
      }
      return result;
    });
  }

  deleteSection(input: unknown, caller: CallerContext): Promise<void> {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId, sectionId } = sectionIdInputSchema.parse(input);
      await (await this.#document(docId, caller)).deleteSection(sectionId, caller.principalId);
    });
  }

  claimSection(input: unknown, caller: CallerContext): Promise<void> {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId, sectionId } = sectionIdInputSchema.parse(input);
      await (await this.#document(docId, caller)).claimSection(sectionId, caller.principalId);
    });
  }

  releaseSection(input: unknown, caller: CallerContext): Promise<void> {
    return executeApplicationOperation(async () => {
      const { docId, sectionId } = sectionIdInputSchema.parse(input);
      await (await this.#document(docId, caller)).releaseSection(sectionId, caller.principalId);
    });
  }

  readClaims(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      const { docId } = documentIdInputSchema.parse(input);
      return (await this.#document(docId, caller)).readClaims(caller.principalId);
    });
  }

  getAwarenessState(input: unknown, caller: CallerContext) {
    return executeApplicationOperation(async () => {
      const { docId } = documentIdInputSchema.parse(input);
      return (await this.#document(docId, caller)).getAwarenessState(caller.principalId);
    });
  }

  heartbeat(input: unknown, caller: CallerContext): Promise<void> {
    return executeApplicationOperation(async () => {
      this.#requireWritesEnabled();
      const { docId } = documentIdInputSchema.parse(input);
      await (await this.#document(docId, caller)).heartbeat(caller.principalId);
    });
  }

  getDiffSince(input: unknown, caller: CallerContext): Promise<string> {
    return executeApplicationOperation(async () => {
      const { docId, sectionId, baseVersion } = diffSinceInputSchema.parse(input);
      const coordinator = await this.#document(docId, caller);
      await coordinator.assertSectionReadable(sectionId, caller.principalId);
      return this.env.SECTION_DO.getByName(sectionDoName(docId, sectionId)).diffSince(baseVersion);
    });
  }

  subscribe(input: unknown, caller: CallerContext): Promise<AsyncIterable<ChangeNotification>> {
    return executeApplicationOperation(async () => {
      this.#requireRealtimeEnabled();
      const { docId, sectionId } = sectionIdInputSchema.parse(input);
      const coordinator = await this.#document(docId, caller);
      await coordinator.assertSectionReadable(sectionId, caller.principalId);
      const response = await this.env.SECTION_DO.getByName(sectionDoName(docId, sectionId)).fetch(
        "https://section-do/subscribe",
        { headers: { Upgrade: "websocket" } },
      );
      const ws = response.webSocket;
      if (!ws) throw new Error("Section subscription was not accepted.");
      ws.accept();
      return changeNotificationStream(ws);
    });
  }
}

export function apiKeyCaller(
  principalId: string,
  tenantId: TenantId = LEGACY_TENANT_ID,
  requestId?: string,
  surface: CallerContext["surface"] = "rest",
): CallerContext {
  return { tenantId, principalId, authentication: "api-key", requestId, surface };
}

export async function deterministicDocumentId(
  principalId: string,
  operationId: string,
  tenantId: TenantId = LEGACY_TENANT_ID,
): Promise<string> {
  // Preserve private-beta idempotency exactly while qualifying every new
  // tenant's routing key.
  const material =
    tenantId === LEGACY_TENANT_ID
      ? `${principalId}\0${operationId}`
      : `${tenantId.length}:${tenantId}${principalId.length}:${principalId}${operationId.length}:${operationId}`;
  const input = new TextEncoder().encode(material);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return `doc_${bytesToBase64Url(new Uint8Array(digest))}`;
}

function changeNotificationStream(ws: WebSocket): AsyncIterable<ChangeNotification> {
  const queue: ChangeNotification[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let failure: Error | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  ws.addEventListener("message", (event: MessageEvent) => {
    const raw =
      typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
    queue.push(JSON.parse(raw) as ChangeNotification);
    notify();
  });
  ws.addEventListener("close", () => {
    closed = true;
    notify();
  });
  ws.addEventListener("error", () => {
    failure = new Error("Section subscription failed.");
    closed = true;
    notify();
  });
  return {
    [Symbol.asyncIterator](): AsyncIterator<ChangeNotification> {
      return {
        async next() {
          while (queue.length === 0 && !closed) await new Promise<void>((resolve) => (wake = resolve));
          if (queue.length > 0) return { value: queue.shift()!, done: false };
          if (failure) throw failure;
          return { value: undefined, done: true };
        },
        async return() {
          closed = true;
          notify();
          ws.close();
          return { value: undefined, done: true };
        },
      };
    },
  };
}
