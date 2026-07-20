const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const body = (name: string) => ({
  required: true,
  content: { "application/json": { schema: ref(name) } },
});
const success = (name: string, status = "200") => ({
  [status]: {
    description: "Successful operation",
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["data"],
          properties: { data: ref(name) },
          additionalProperties: false,
        },
      },
    },
  },
  "400": { $ref: "#/components/responses/Error" },
  "401": { $ref: "#/components/responses/Error" },
  "403": { $ref: "#/components/responses/Error" },
  "404": { $ref: "#/components/responses/Error" },
  "409": { $ref: "#/components/responses/Error" },
  "413": { $ref: "#/components/responses/Error" },
  "405": { $ref: "#/components/responses/MethodNotAllowed" },
  "500": { $ref: "#/components/responses/Error" },
  "503": { $ref: "#/components/responses/Error" },
});
const doc = { name: "docId", in: "path", required: true, schema: ref("Identifier") };
const section = { name: "sectionId", in: "path", required: true, schema: ref("Identifier") };
const agent = { name: "agentId", in: "path", required: true, schema: ref("Identifier") };
const closedObject = (required: string[], properties: Record<string, unknown>) => ({
  type: "object",
  required,
  properties,
  additionalProperties: false,
});

/** Source of truth for the checked-in, SDK-generation-ready OpenAPI artifact. */
export const OPENAPI_V1 = {
  openapi: "3.1.0",
  info: { title: "Amethyst API", version: "1.0.0" },
  servers: [{ url: "/api/v1" }],
  security: [{ ApiKey: [], AgentId: [], TenantId: [] }, { BrowserSession: [] }, { HumanSession: [] }],
  paths: {
    "/tenant/agents/{agentId}/api-key": {
      post: {
        operationId: "mintTenantAgentCredential",
        security: [{ HumanSession: [] }],
        parameters: [agent],
        requestBody: body("TenantAgentCredentialRequest"),
        responses: success("TenantAgentCredential", "201"),
      },
      put: {
        operationId: "rotateTenantAgentCredential",
        security: [{ HumanSession: [] }],
        parameters: [agent],
        requestBody: body("TenantAgentCredentialRequest"),
        responses: success("TenantAgentCredential"),
      },
      delete: {
        operationId: "revokeTenantAgentCredential",
        security: [{ HumanSession: [] }],
        parameters: [agent],
        requestBody: body("TenantAgentCredentialRequest"),
        responses: success("TenantAgentCredential"),
      },
    },
    "/browser/invites/exchange": {
      post: {
        operationId: "exchangeBrowserInvite",
        security: [],
        requestBody: body("ExchangeBrowserInviteRequest"),
        responses: success("BrowserSessionBootstrap", "201"),
      },
    },
    "/browser/session/logout": {
      post: {
        operationId: "logoutBrowserSession",
        security: [{ BrowserSession: [] }],
        parameters: [
          { name: "X-Amethyst-CSRF", in: "header", required: true, schema: { type: "string", minLength: 1 } },
        ],
        responses: success("NullResult"),
      },
    },
    "/documents": {
      get: { operationId: "listDocuments", responses: success("DocumentList") },
      post: {
        operationId: "createDocument",
        requestBody: body("CreateDocumentRequest"),
        responses: success("CreatedDocument", "201"),
      },
    },
    "/documents/{docId}": {
      get: { operationId: "getDocumentMetadata", parameters: [doc], responses: success("DocumentMetadata") },
    },
    "/documents/{docId}/markdown": {
      get: {
        operationId: "getMarkdownProjection",
        parameters: [doc],
        responses: success("MarkdownProjection"),
      },
    },
    "/documents/{docId}/events": {
      get: {
        operationId: "getDocumentEvents",
        parameters: [
          doc,
          { name: "afterCursor", in: "query", required: true, schema: { type: "integer", minimum: 0 } },
        ],
        responses: success("DocumentEventBatch"),
      },
    },
    "/documents/{docId}/events/stream": {
      get: {
        operationId: "openDocumentEventStream",
        description:
          "WebSocket upgrade. Replays afterCursor, then emits metadata-only event frames. Clients ACK cursors; slow, expired, revoked, or gapped connections close with an actionable frame.",
        parameters: [
          doc,
          { name: "afterCursor", in: "query", required: true, schema: { type: "integer", minimum: 0 } },
        ],
        responses: {
          "101": { description: "WebSocket protocol upgrade" },
          "401": { $ref: "#/components/responses/Error" },
          "404": { $ref: "#/components/responses/Error" },
          "503": { $ref: "#/components/responses/Error" },
        },
        "x-amethyst-websocket-frames": {
          server: [ref("RealtimeEventFrame"), ref("DocumentEventGap"), ref("RealtimeCloseFrame")],
          client: [ref("RealtimeAckFrame")],
        },
      },
    },
    "/documents/{docId}/sections": {
      get: { operationId: "listSections", parameters: [doc], responses: success("SectionList") },
      post: {
        operationId: "createSection",
        parameters: [doc],
        requestBody: body("CreateSectionRequest"),
        responses: success("CreatedSection", "201"),
      },
    },
    "/documents/{docId}/sections/{sectionId}": {
      get: { operationId: "readSection", parameters: [doc, section], responses: success("SectionSnapshot") },
      put: {
        operationId: "updateSection",
        parameters: [doc, section],
        requestBody: body("UpdateSectionRequest"),
        responses: success("SectionUpdateResult"),
      },
      delete: { operationId: "deleteSection", parameters: [doc, section], responses: success("NullResult") },
    },
    "/documents/{docId}/collaborators": {
      post: {
        operationId: "addCollaborator",
        parameters: [doc],
        requestBody: body("AddCollaboratorRequest"),
        responses: success("NullResult", "201"),
      },
    },
    "/documents/{docId}/browser-invites": {
      post: {
        operationId: "createBrowserInvite",
        parameters: [doc],
        requestBody: body("CreateBrowserInviteRequest"),
        responses: success("BrowserInvite", "201"),
      },
    },
    "/documents/{docId}/collaborators/{agentId}": {
      delete: {
        operationId: "removeCollaborator",
        parameters: [doc, agent],
        responses: success("NullResult"),
      },
    },
    "/documents/{docId}/ownership": {
      put: {
        operationId: "transferOwnership",
        parameters: [doc],
        requestBody: body("TransferOwnershipRequest"),
        responses: success("NullResult"),
      },
    },
    "/documents/{docId}/claims": {
      get: { operationId: "readClaims", parameters: [doc], responses: success("ClaimList") },
    },
    "/documents/{docId}/sections/{sectionId}/claim": {
      put: { operationId: "claimSection", parameters: [doc, section], responses: success("NullResult") },
      delete: { operationId: "releaseSection", parameters: [doc, section], responses: success("NullResult") },
    },
    "/documents/{docId}/awareness": {
      get: { operationId: "getAwarenessState", parameters: [doc], responses: success("PresenceList") },
    },
    "/documents/{docId}/heartbeat": {
      post: { operationId: "heartbeat", parameters: [doc], responses: success("NullResult") },
    },
    "/documents/{docId}/sections/{sectionId}/diff": {
      get: {
        operationId: "getDiffSince",
        parameters: [
          doc,
          section,
          { name: "baseVersion", in: "query", required: true, schema: { type: "string", minLength: 1 } },
        ],
        responses: success("MarkdownDiff"),
      },
    },
  },
  components: {
    securitySchemes: {
      ApiKey: { type: "http", scheme: "bearer" },
      AgentId: { type: "apiKey", in: "header", name: "X-Amethyst-Agent-Id" },
      TenantId: { type: "apiKey", in: "header", name: "X-Amethyst-Tenant-Id" },
      HumanSession: {
        type: "apiKey",
        in: "cookie",
        name: "__Secure-better-auth.session_token",
        description: "Better Auth human session with a verified active organization membership.",
      },
      BrowserSession: {
        type: "apiKey",
        in: "cookie",
        name: "__Host-amethyst_session",
        description:
          "Document-scoped browser session. Mutating requests additionally require an exact same-origin Origin and X-Amethyst-CSRF header.",
      },
    },
    schemas: {
      Identifier: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" },
      ExternalPrincipal: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        pattern: "^(?!browser:)[A-Za-z0-9][A-Za-z0-9._:-]*$",
      },
      Title: { type: "string", minLength: 1, maxLength: 500 },
      BaseVersion: { type: "string", minLength: 1, maxLength: 65_536 },
      CollaboratorRole: { type: "string", enum: ["editor", "viewer"] },
      TenantAgentCredentialRequest: closedObject(["reason"], {
        reason: { type: "string", minLength: 1, maxLength: 500 },
      }),
      TenantAgentCredential: closedObject(["tenantId", "agentId", "credentialId"], {
        tenantId: ref("Identifier"),
        agentId: ref("Identifier"),
        credentialId: { type: "string", minLength: 1 },
        apiKey: { type: "string", minLength: 1 },
      }),
      CreateDocumentRequest: closedObject(["title", "operationId"], {
        title: ref("Title"),
        operationId: ref("Identifier"),
      }),
      CreateSectionRequest: closedObject(["title"], {
        title: ref("Title"),
        afterSectionId: ref("Identifier"),
      }),
      UpdateSectionRequest: closedObject(["markdown", "baseVersion"], {
        markdown: { type: "string" },
        baseVersion: ref("BaseVersion"),
      }),
      AddCollaboratorRequest: closedObject(["agentId"], {
        agentId: ref("ExternalPrincipal"),
        role: ref("CollaboratorRole"),
      }),
      CreateBrowserInviteRequest: closedObject(["principalId", "role", "expiresInSeconds"], {
        principalId: ref("Identifier"),
        role: ref("CollaboratorRole"),
        expiresInSeconds: { type: "integer", minimum: 60, maximum: 86_400 },
      }),
      ExchangeBrowserInviteRequest: closedObject(["inviteToken"], {
        inviteToken: { type: "string", minLength: 40, maxLength: 256 },
      }),
      BrowserInvite: closedObject(["inviteToken", "expiresAt"], {
        inviteToken: { type: "string" },
        expiresAt: { type: "integer", minimum: 0 },
      }),
      BrowserSessionBootstrap: closedObject(["csrfToken", "expiresAt", "docId", "role", "principalId"], {
        csrfToken: { type: "string" },
        expiresAt: { type: "integer", minimum: 0 },
        docId: ref("Identifier"),
        role: ref("CollaboratorRole"),
        principalId: ref("Identifier"),
      }),
      TransferOwnershipRequest: closedObject(["newOwnerAgentId"], {
        newOwnerAgentId: ref("ExternalPrincipal"),
      }),
      CreatedDocument: closedObject(["docId", "title"], { docId: ref("Identifier"), title: ref("Title") }),
      DocumentSummary: closedObject(["docId", "title"], { docId: ref("Identifier"), title: ref("Title") }),
      DocumentList: { type: "array", items: ref("DocumentSummary") },
      DocumentEvent: closedObject(["cursor", "type", "occurredAt", "actorId", "operation"], {
        cursor: { type: "integer", minimum: 1 },
        type: { type: "string", enum: ["content", "structure", "membership", "claim", "presence"] },
        occurredAt: { type: "integer", minimum: 0 },
        actorId: ref("Identifier"),
        operation: { type: "string" },
        sectionId: ref("Identifier"),
        principalId: ref("Identifier"),
        baseVersion: ref("BaseVersion"),
      }),
      DocumentEvents: closedObject(["status", "events", "nextCursor"], {
        status: { type: "string", const: "events" },
        events: { type: "array", maxItems: 64, items: ref("DocumentEvent") },
        nextCursor: { type: "integer", minimum: 0 },
      }),
      DocumentEventGap: closedObject(["status", "cursor", "action"], {
        status: { type: "string", const: "gap" },
        cursor: { type: "integer", minimum: 0 },
        action: { type: "string", const: "resync_document" },
      }),
      DocumentEventBatch: { oneOf: [ref("DocumentEvents"), ref("DocumentEventGap")] },
      RealtimeEventFrame: closedObject(["type", "event"], {
        type: { type: "string", const: "event" },
        event: ref("DocumentEvent"),
      }),
      RealtimeAckFrame: closedObject(["type", "cursor"], {
        type: { type: "string", const: "ack" },
        cursor: { type: "integer", minimum: 0 },
      }),
      RealtimeCloseFrame: closedObject(["type", "reason", "action"], {
        type: { type: "string", const: "close" },
        reason: { type: "string" },
        action: { type: "string" },
      }),
      DocumentMetadata: closedObject(["title", "sectionCount", "collaborators"], {
        title: ref("Title"),
        sectionCount: { type: "integer", minimum: 0 },
        collaborators: { type: "array", items: ref("Identifier") },
      }),
      SectionSummary: closedObject(["sectionId", "title"], {
        sectionId: ref("Identifier"),
        title: ref("Title"),
      }),
      SectionList: { type: "array", items: ref("SectionSummary") },
      CreatedSection: closedObject(["sectionId", "title", "createdAt"], {
        sectionId: ref("Identifier"),
        title: ref("Title"),
        createdAt: { type: "integer", minimum: 0 },
      }),
      SectionSnapshot: closedObject(["markdown", "baseVersion"], {
        markdown: { type: "string" },
        baseVersion: ref("BaseVersion"),
      }),
      AppliedSectionUpdate: closedObject(["status", "markdown", "baseVersion"], {
        status: { type: "string", const: "applied" },
        markdown: { type: "string" },
        baseVersion: ref("BaseVersion"),
      }),
      ConflictedSectionUpdate: closedObject(
        ["status", "code", "recovery", "message", "markdown", "baseVersion"],
        {
          status: { type: "string", const: "conflict" },
          code: { type: "string", const: "overlapping_changes" },
          recovery: { type: "string", const: "re_read_and_retry" },
          message: { type: "string" },
          markdown: { type: "string" },
          baseVersion: ref("BaseVersion"),
        },
      ),
      SectionUpdateResult: { oneOf: [ref("AppliedSectionUpdate"), ref("ConflictedSectionUpdate")] },
      Claim: closedObject(["sectionId", "agentId", "claimedAt"], {
        sectionId: ref("Identifier"),
        agentId: ref("Identifier"),
        claimedAt: { type: "integer", minimum: 0 },
      }),
      ClaimList: { type: "array", items: ref("Claim") },
      Presence: closedObject(["agentId", "connectedAt", "lastSeenAt", "status", "currentSectionId"], {
        agentId: ref("Identifier"),
        connectedAt: { type: "integer", minimum: 0 },
        lastSeenAt: { type: "integer", minimum: 0 },
        status: { type: "string", enum: ["connected", "disconnected"] },
        currentSectionId: { oneOf: [ref("Identifier"), { type: "null" }] },
      }),
      PresenceList: { type: "array", items: ref("Presence") },
      ProjectionManifestEntry: closedObject(["sectionId", "title", "baseVersion"], {
        sectionId: ref("Identifier"),
        title: ref("Title"),
        baseVersion: ref("BaseVersion"),
      }),
      MarkdownProjection: closedObject(["revision", "markdown", "manifest"], {
        revision: { type: "string", pattern: "^rev_[A-Za-z0-9_-]+$" },
        markdown: { type: "string" },
        manifest: { type: "array", items: ref("ProjectionManifestEntry") },
      }),
      MarkdownDiff: { type: "string" },
      NullResult: { type: "null" },
      ErrorCode: {
        type: "string",
        enum: [
          "unauthorized",
          "forbidden",
          "tenant_required",
          "invalid_request",
          "resource_not_found",
          "stale_version",
          "conflict",
          "limit_exceeded",
          "service_unavailable",
          "internal",
          "configuration_error",
          "request_too_large",
          "method_not_allowed",
        ],
      },
      ErrorEnvelope: closedObject(["error"], {
        error: closedObject(["code", "message", "retryable"], {
          code: ref("ErrorCode"),
          message: { type: "string" },
          retryable: { type: "boolean" },
        }),
      }),
    },
    responses: {
      Error: {
        description: "Stable API error",
        content: { "application/json": { schema: ref("ErrorEnvelope") } },
      },
      MethodNotAllowed: {
        description: "The resource exists but does not support this method",
        headers: { Allow: { schema: { type: "string" } } },
        content: { "application/json": { schema: ref("ErrorEnvelope") } },
      },
    },
  },
} as const;

export function serializeOpenApi(): string {
  return `${JSON.stringify(OPENAPI_V1, null, 2)}\n`;
}
