import { APIError, betterAuth } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { consumeInvitationQuota } from "./invitation-quota.ts";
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
  inviter: {
    user: { id: string };
  };
}

export interface VerificationEmail {
  user: {
    email: string;
  };
  url: string;
  token: string;
}

export interface BetterAuthConfig {
  database: D1Database;
  secret: string;
  baseURL?: string;
  /** Public browser application origin permitted to call the auth API. */
  applicationOrigin?: string;
  /** Emails allowed to bootstrap a tenant during the private beta. */
  betaOwnerEmails?: readonly string[];
  sendVerificationEmail?: (message: VerificationEmail) => Promise<void>;
  sendOrganizationInvitation?: (invitation: OrganizationInvitation) => Promise<void>;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizeOrigin(origin: string): string {
  const parsed = new URL(origin);
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Amethyst application URL must be an origin.");
  }
  return parsed.origin;
}

async function hasPendingInvitation(database: D1Database, email: string): Promise<boolean> {
  const invitation = await database
    .prepare(
      'SELECT "expiresAt" FROM "invitation" WHERE lower("email") = ? AND "status" = ? ORDER BY "createdAt" DESC LIMIT 1',
    )
    .bind(normalizeEmail(email), "pending")
    .first<{ expiresAt: number | string | Date }>();
  if (!invitation) return false;

  const expiresAt =
    invitation.expiresAt instanceof Date
      ? invitation.expiresAt
      : new Date(
          typeof invitation.expiresAt === "number" && invitation.expiresAt < 10_000_000_000
            ? invitation.expiresAt * 1000
            : invitation.expiresAt,
        );
  return Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() > Date.now();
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

  const betaOwnerEmails = new Set((config.betaOwnerEmails ?? []).map(normalizeEmail));
  const emailAndPasswordEnabled = Boolean(config.sendVerificationEmail);
  const applicationOrigin = config.applicationOrigin ? normalizeOrigin(config.applicationOrigin) : undefined;

  return betterAuth({
    database: config.database,
    secret: config.secret,
    baseURL: config.baseURL,
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/organization/invite-member": { window: 60, max: 10 },
      },
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    ...(applicationOrigin ? { trustedOrigins: [applicationOrigin] } : {}),
    emailAndPassword: {
      enabled: emailAndPasswordEnabled,
      requireEmailVerification: true,
      autoSignIn: false,
    },
    ...(config.sendVerificationEmail
      ? {
          emailVerification: {
            sendOnSignUp: true,
            autoSignInAfterVerification: false,
            sendVerificationEmail: config.sendVerificationEmail,
          },
          databaseHooks: {
            user: {
              create: {
                before: async (user: { email: string }) =>
                  betaOwnerEmails.has(normalizeEmail(user.email)) ||
                  (await hasPendingInvitation(config.database, user.email)),
              },
            },
          },
        }
      : {}),
    plugins: [
      organization({
        ac: tenantAccessControl,
        roles: tenantRoles,
        allowUserToCreateOrganization: (user) => betaOwnerEmails.has(normalizeEmail(user.email)),
        organizationLimit: 1,
        requireEmailVerificationOnInvitation: true,
        organizationHooks: {
          beforeCreateInvitation: async ({ invitation }) => {
            const allowed = await consumeInvitationQuota({
              database: config.database,
              organizationId: invitation.organizationId,
              actorId: invitation.inviterId,
            });
            if (!allowed) {
              throw new APIError("TOO_MANY_REQUESTS", {
                code: "INVITATION_RATE_LIMITED",
                message: "Too many organization invitations. Try again later.",
              });
            }
          },
        },
        ...(config.sendOrganizationInvitation
          ? { sendInvitationEmail: config.sendOrganizationInvitation }
          : {}),
      }),
    ],
  });
}

export type AmethystAuth = ReturnType<typeof createAmethystAuth>;
