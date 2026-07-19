import { describe, expect, it } from "vitest";
import { deterministicDocumentId } from "../../src/application/operations.ts";
import { LEGACY_TENANT_ID, tenantIdSchema, tenantPrincipalId } from "../../src/auth/tenant.ts";

describe("tenant identity", () => {
  it("reserves a valid tenant for private-beta state migration", () => {
    expect(tenantIdSchema.parse(LEGACY_TENANT_ID)).toBe("legacy");
  });

  it("namespaces identical subjects without leaking tenant or subject labels", async () => {
    const alpha = await tenantPrincipalId("tenant-alpha", "same-user");
    const beta = await tenantPrincipalId("tenant-beta", "same-user");
    expect(alpha).not.toBe(beta);
    expect(alpha).toMatch(/^prn_[A-Za-z0-9_-]{43}$/);
    expect(alpha).not.toContain("tenant-alpha");
    expect(alpha).not.toContain("same-user");
    expect(await tenantPrincipalId("tenant-alpha", "same-user")).toBe(alpha);
  });

  it("uses unambiguous length-prefixed input", async () => {
    expect(await tenantPrincipalId("ab", "c")).not.toBe(await tenantPrincipalId("a", "bc"));
  });

  it("preserves legacy document ids while separating tenant create replays", async () => {
    const implicitLegacy = await deterministicDocumentId("owner", "create-1");
    expect(await deterministicDocumentId("owner", "create-1", LEGACY_TENANT_ID)).toBe(implicitLegacy);
    expect(await deterministicDocumentId("owner", "create-1", "tenant-alpha")).not.toBe(implicitLegacy);
    expect(await deterministicDocumentId("owner", "create-1", "tenant-alpha")).not.toBe(
      await deterministicDocumentId("owner", "create-1", "tenant-beta"),
    );
  });
});
