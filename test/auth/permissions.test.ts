import { describe, expect, it } from "vitest";
import { tenantAdminRole, tenantMemberRole, tenantOwnerRole } from "../../src/auth/permissions.ts";

describe("tenant access control", () => {
  it("allows every tenant member to create a document without granting document content access", () => {
    expect(tenantMemberRole.authorize({ document: ["create"] }).success).toBe(true);
    expect(tenantMemberRole.authorize({ agentCredential: ["create"] }).success).toBe(false);
  });

  it("reserves agent credential lifecycle administration for tenant admins and owners", () => {
    const lifecycle = { agentCredential: ["create", "read", "rotate", "revoke"] } as const;
    expect(tenantAdminRole.authorize(lifecycle).success).toBe(true);
    expect(tenantOwnerRole.authorize(lifecycle).success).toBe(true);
  });

  it("preserves Better Auth organization governance defaults", () => {
    expect(tenantMemberRole.authorize({ member: ["delete"] }).success).toBe(false);
    expect(tenantAdminRole.authorize({ invitation: ["create"] }).success).toBe(true);
    expect(tenantOwnerRole.authorize({ organization: ["delete"] }).success).toBe(true);
  });
});
