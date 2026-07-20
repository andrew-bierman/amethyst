import { describe, expect, it } from "vitest";
import artifact from "../../openapi.v1.json" with { type: "json" };
import { OPENAPI_V1, serializeOpenApi } from "../../src/contracts/openapi.ts";

interface SchemaRef {
  $ref: string;
}
interface OperationShape {
  operationId: string;
  requestBody?: { content: { "application/json": { schema: SchemaRef } } };
  responses: Record<string, { content?: { "application/json": { schema: Record<string, unknown> } } }>;
}

const EXPECTED_OPERATIONS = [
  "addCollaborator",
  "claimSection",
  "createBrowserInvite",
  "createDocument",
  "createSection",
  "deleteSection",
  "exchangeBrowserInvite",
  "getAwarenessState",
  "getDiffSince",
  "getDocumentEvents",
  "getDocumentMetadata",
  "getMarkdownProjection",
  "heartbeat",
  "listDocuments",
  "listSections",
  "logoutBrowserSession",
  "mintTenantAgentCredential",
  "openDocumentEventStream",
  "readClaims",
  "readSection",
  "releaseSection",
  "removeCollaborator",
  "revokeTenantAgentCredential",
  "rotateTenantAgentCredential",
  "transferOwnership",
  "updateSection",
];

function operations(): OperationShape[] {
  const paths = OPENAPI_V1.paths as unknown as Record<string, Record<string, OperationShape>>;
  return Object.values(paths).flatMap((path) => Object.values(path));
}

describe("OpenAPI v1 contract", () => {
  it("has no semantic drift from its checked-in artifact", () => {
    expect(JSON.stringify(artifact)).toBe(JSON.stringify(OPENAPI_V1));
    expect(JSON.parse(serializeOpenApi())).toEqual(artifact);
  });

  it("models API-key or browser-session authentication without exposing exchange", () => {
    expect(OPENAPI_V1.security).toEqual([
      { ApiKey: [], AgentId: [], TenantId: [] },
      { BrowserSession: [] },
      { HumanSession: [] },
    ]);
    expect(OPENAPI_V1.paths["/browser/invites/exchange"].post.security).toEqual([]);
    expect(OPENAPI_V1.paths["/browser/session/logout"].post).toMatchObject({
      security: [{ BrowserSession: [] }],
      parameters: [{ name: "X-Amethyst-CSRF", in: "header", required: true }],
    });
  });

  it("describes every runtime operation with precise request and success data schemas", () => {
    expect(
      operations()
        .map(({ operationId }) => operationId)
        .sort(),
    ).toEqual(EXPECTED_OPERATIONS);
    const schemas = OPENAPI_V1.components.schemas as unknown as Record<
      string,
      {
        type?: string;
        required?: string[];
        properties?: Record<string, unknown>;
        additionalProperties?: boolean;
      }
    >;
    for (const operation of operations()) {
      if (operation.operationId === "openDocumentEventStream") {
        expect(operation.responses["101"]).toBeDefined();
        continue;
      }
      const successResponse = Object.entries(operation.responses).find(([status]) => status.startsWith("2"));
      expect(successResponse, operation.operationId).toBeDefined();
      const successSchema = successResponse?.[1].content?.["application/json"].schema;
      expect(successSchema, `${operation.operationId} success envelope`).toMatchObject({
        type: "object",
        required: ["data"],
        additionalProperties: false,
      });
      expect(successSchema?.properties).toMatchObject({
        data: { $ref: expect.stringMatching(/^#\/components\/schemas\//) },
      });

      const requestRef = operation.requestBody?.content["application/json"].schema.$ref;
      if (requestRef) {
        const requestName = requestRef.split("/").at(-1)!;
        const requestSchema = schemas[requestName];
        expect(requestSchema?.type, `${operation.operationId} request type`).toBe("object");
        expect(requestSchema?.additionalProperties, `${operation.operationId} generic request`).toBe(false);
        expect(
          requestSchema?.required?.length,
          `${operation.operationId} request required fields`,
        ).toBeGreaterThan(0);
        expect(Object.keys(requestSchema?.properties ?? {}).length).toBeGreaterThan(0);
      }
    }
  });

  it("documents both credentials, constrained errors, 405 responses, and no administration secret", () => {
    expect(OPENAPI_V1.components.securitySchemes).toHaveProperty("ApiKey");
    expect(OPENAPI_V1.components.securitySchemes).toHaveProperty("AgentId");
    expect(OPENAPI_V1.components.securitySchemes).toHaveProperty("TenantId");
    expect(OPENAPI_V1.components.securitySchemes).toHaveProperty("HumanSession");
    expect(JSON.stringify(OPENAPI_V1)).not.toContain("ADMIN_SECRET");
    expect(OPENAPI_V1.components.schemas.ErrorCode.enum).toEqual([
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
    ]);
    for (const operation of operations()) {
      if (operation.operationId === "openDocumentEventStream") continue;
      expect(operation.responses).toHaveProperty("401");
      expect(operation.responses).toHaveProperty("405");
      expect(operation.responses).toHaveProperty("500");
      expect(operation.responses).toHaveProperty("503");
    }
  });
});
