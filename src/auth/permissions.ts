import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";

/**
 * Organization permissions govern tenant-level administration only. Document
 * content remains protected by the coordinator's owner/editor/viewer roles.
 */
export const tenantStatements = {
  ...defaultStatements,
  document: ["create"],
  agentCredential: ["create", "read", "rotate", "revoke"],
} as const;

export const tenantAccessControl = createAccessControl(tenantStatements);

export const tenantOwnerRole = tenantAccessControl.newRole({
  ...ownerAc.statements,
  document: ["create"],
  agentCredential: ["create", "read", "rotate", "revoke"],
});

export const tenantAdminRole = tenantAccessControl.newRole({
  ...adminAc.statements,
  document: ["create"],
  agentCredential: ["create", "read", "rotate", "revoke"],
});

export const tenantMemberRole = tenantAccessControl.newRole({
  ...memberAc.statements,
  document: ["create"],
  agentCredential: [],
});

export const tenantRoles = {
  owner: tenantOwnerRole,
  admin: tenantAdminRole,
  member: tenantMemberRole,
} as const;

export type TenantRole = keyof typeof tenantRoles;
