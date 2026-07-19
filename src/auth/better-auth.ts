import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { tenantAccessControl, tenantRoles } from "./permissions.ts";

const BETTER_AUTH_SECRET_MIN_LENGTH = 32;

export interface OrganizationInvitation {
  id: string;
  email: string;
  role: string;
  organization: {
    id: string;
    name: string;
    slug: string;
  };
}

export interface BetterAuthConfig {
  database: D1Database;
  secret: string;
  baseURL?: string;
  sendOrganizationInvitation?: (invitation: OrganizationInvitation) => Promise<void>;
}

/**
 * Creates Amethyst's human identity and tenant-membership authority.
 *
 * Better Auth organizations map one-to-one to Amethyst tenants. Document
 * owner/editor/viewer authorization remains in the document coordinator and
 * is deliberately not duplicated here.
 */
export function createAmethystAuth(config: BetterAuthConfig) {
  if (config.secret.length < BETTER_AUTH_SECRET_MIN_LENGTH) {
    throw new Error(`Better Auth secret must contain at least ${BETTER_AUTH_SECRET_MIN_LENGTH} characters.`);
  }

  return betterAuth({
    database: config.database,
    secret: config.secret,
    baseURL: config.baseURL,
    plugins: [
      organization({
        ac: tenantAccessControl,
        roles: tenantRoles,
        requireEmailVerificationOnInvitation: true,
        ...(config.sendOrganizationInvitation
          ? { sendInvitationEmail: config.sendOrganizationInvitation }
          : {}),
      }),
    ],
  });
}

export type AmethystAuth = ReturnType<typeof createAmethystAuth>;
