import { describe, expect, it, vi } from "vitest";
import { LEGACY_TENANT_ID, tenantPrincipalId } from "../../../src/auth/tenant.ts";
import {
  agentPrincipalId,
  type ConnectAgentInput,
  connectAgent,
  createDocumentWithSections,
  loadWorkspace,
  toWorkspaceError,
} from "../src/server/workspace-operations.server";

const apiError = (code: string) => Object.assign(new Error(`upstream detail for ${code}`), { code });

describe("agentPrincipalId", () => {
  it.each([
    ["org-1", "repo-assistant"],
    ["Zk3_organization.id", "a"],
    ["ab", "c"],
    ["a", "bc"],
  ])("matches the principal the API derives for %s / %s", async (tenantId, agentId) => {
    expect(await agentPrincipalId(tenantId, agentId)).toBe(await tenantPrincipalId(tenantId, agentId));
  });

  it("keeps legacy labels unchanged, as API authentication does", async () => {
    expect(await agentPrincipalId(LEGACY_TENANT_ID, "repo-assistant")).toBe("repo-assistant");
  });
});

describe("toWorkspaceError", () => {
  it("replaces upstream messages with safe ones", () => {
    expect(toWorkspaceError(apiError("service_unavailable"))).toMatchObject({
      code: "service_unavailable",
      message: "This action is temporarily disabled. Try again later.",
    });
    const unknown = toWorkspaceError(new Error("SQLITE_CONSTRAINT secret"));
    expect(unknown.code).toBe("internal");
    expect(unknown.message).not.toContain("SQLITE");
  });
});

describe("loadWorkspace", () => {
  it("returns only document IDs and titles", async () => {
    const listDocuments = vi.fn().mockResolvedValue([{ docId: "doc_1", title: "Plan", extra: "hidden" }]);
    expect(await loadWorkspace({ listDocuments })).toEqual({
      status: "ready",
      documents: [{ docId: "doc_1", title: "Plan" }],
    });
  });

  it.each([
    ["unauthorized", "signed-out"],
    ["tenant_required", "tenant-required"],
    ["internal", "unavailable"],
  ])("maps %s to %s", async (code, status) => {
    const listDocuments = vi.fn().mockRejectedValue(apiError(code));
    expect(await loadWorkspace({ listDocuments })).toMatchObject({ status });
  });
});

describe("createDocumentWithSections", () => {
  const input = { title: "Plan", operationId: "web-1", sections: ["Overview", "Risks", "Scope"] };
  const fakeApi = () => ({
    createDocument: vi.fn().mockResolvedValue({ docId: "doc_1", title: "Plan" }),
    listSections: vi.fn().mockResolvedValue([]),
    createSection: vi.fn().mockResolvedValue({ sectionId: "s", title: "t", createdAt: 1 }),
  });

  it("creates sections in the requested order", async () => {
    const api = fakeApi();
    expect(await createDocumentWithSections(api, input)).toEqual({
      docId: "doc_1",
      title: "Plan",
      missingSections: [],
    });
    expect(api.createDocument).toHaveBeenCalledWith({ title: "Plan", operationId: "web-1" });
    expect(api.createSection.mock.calls).toEqual([
      ["doc_1", { title: "Overview" }],
      ["doc_1", { title: "Risks" }],
      ["doc_1", { title: "Scope" }],
    ]);
  });

  it("does not duplicate sections when an interrupted create is replayed", async () => {
    const api = fakeApi();
    api.listSections.mockResolvedValue([{ sectionId: "s1", title: "Overview" }]);
    await createDocumentWithSections(api, input);
    expect(api.createSection.mock.calls.map(([, body]) => body.title)).toEqual(["Risks", "Scope"]);
  });

  it("reports the sections that are missing instead of failing a created document", async () => {
    const api = fakeApi();
    api.createSection.mockResolvedValueOnce({}).mockRejectedValueOnce(apiError("limit_exceeded"));
    expect(await createDocumentWithSections(api, input)).toMatchObject({
      docId: "doc_1",
      missingSections: ["Risks", "Scope"],
    });
  });

  it("fails without touching sections when the document is not created", async () => {
    const api = fakeApi();
    api.createDocument.mockRejectedValue(apiError("service_unavailable"));
    await expect(createDocumentWithSections(api, input)).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(api.listSections).not.toHaveBeenCalled();
  });
});

describe("connectAgent", () => {
  const input: ConnectAgentInput = {
    docId: "doc_1",
    agentId: "repo-assistant",
    role: "editor",
    credential: "new",
    reason: "Connect the repo agent",
  };
  const fakeApi = () => ({
    mintTenantAgentCredential: vi.fn().mockResolvedValue({
      tenantId: "org-1",
      agentId: "repo-assistant",
      credentialId: "cred_1",
      apiKey: "raw-key",
    }),
    addCollaborator: vi.fn().mockResolvedValue(null),
    revokeTenantAgentCredential: vi.fn().mockResolvedValue({}),
  });
  const activeTenant = async () => "org-1";

  it("grants the derived principal rather than the visible label", async () => {
    const api = fakeApi();
    expect(await connectAgent(api, input, activeTenant)).toEqual({
      agentId: "repo-assistant",
      tenantId: "org-1",
      role: "editor",
      apiKey: "raw-key",
    });
    expect(api.addCollaborator).toHaveBeenCalledWith("doc_1", {
      agentId: await tenantPrincipalId("org-1", "repo-assistant"),
      role: "editor",
    });
    expect(api.revokeTenantAgentCredential).not.toHaveBeenCalled();
  });

  it("adds an agent that already has a key without issuing another", async () => {
    const api = fakeApi();
    const result = await connectAgent(api, { ...input, credential: "existing", reason: "" }, activeTenant);
    expect(result.apiKey).toBeNull();
    expect(api.mintTenantAgentCredential).not.toHaveBeenCalled();
    expect(api.addCollaborator).toHaveBeenCalledWith("doc_1", {
      agentId: await tenantPrincipalId("org-1", "repo-assistant"),
      role: "editor",
    });
  });

  it.each([
    ["conflict", /already has a live key/],
    ["forbidden", /owners and administrators/],
    ["service_unavailable", /temporarily disabled/],
  ])("grants nothing when issuing the key fails with %s", async (code, message) => {
    const api = fakeApi();
    api.mintTenantAgentCredential.mockRejectedValue(apiError(code));
    await expect(connectAgent(api, input, activeTenant)).rejects.toThrow(message);
    expect(api.addCollaborator).not.toHaveBeenCalled();
    expect(api.revokeTenantAgentCredential).not.toHaveBeenCalled();
  });

  it("revokes the new key when the document grant fails", async () => {
    const api = fakeApi();
    api.addCollaborator.mockRejectedValue(apiError("resource_not_found"));
    await expect(connectAgent(api, input, activeTenant)).rejects.toMatchObject({
      code: "resource_not_found",
    });
    expect(api.revokeTenantAgentCredential).toHaveBeenCalledWith("repo-assistant", {
      reason: expect.any(String),
    });
  });

  it("says so when the unused key could not be revoked", async () => {
    const api = fakeApi();
    api.addCollaborator.mockRejectedValue(apiError("resource_not_found"));
    api.revokeTenantAgentCredential.mockRejectedValue(apiError("internal"));
    await expect(connectAgent(api, input, activeTenant)).rejects.toMatchObject({ code: "rollback_failed" });
  });
});
