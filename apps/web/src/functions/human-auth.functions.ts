import { createServerFn } from "@tanstack/react-start";
import { safeReturnTo, verificationToken } from "../features/auth/input";
import { browserClient } from "../server/amethyst.server";
import { humanAuthRequest } from "../server/human-auth.server";
import { clearSession, requireSession } from "../server/session.server";

const requiredText = (value: unknown, field: string, maxLength: number) => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${field} is too long.`);
  return normalized;
};

const email = (value: unknown) => {
  const normalized = requiredText(value, "Email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error("Enter a valid email address.");
  return normalized;
};

const password = (value: unknown) => {
  if (typeof value !== "string" || value.length < 8 || value.length > 128) {
    throw new Error("Password must be between 8 and 128 characters.");
  }
  return value;
};

const opaqueId = (value: unknown, field: string) => {
  const id = requiredText(value, field, 128);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`${field} is invalid.`);
  return id;
};

interface HumanSession {
  user: { id: string; name: string; email: string };
  session: { id: string; activeOrganizationId?: string | null };
}

interface HumanOrganization {
  id: string;
  name: string;
  slug: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseSession(value: unknown): HumanSession | null {
  if (value === null) return null;
  if (!isRecord(value) || !isRecord(value.user) || !isRecord(value.session)) {
    throw new Error("Authentication returned an invalid session.");
  }
  const { user, session } = value;
  if (
    typeof user.id !== "string" ||
    typeof user.name !== "string" ||
    typeof user.email !== "string" ||
    typeof session.id !== "string"
  ) {
    throw new Error("Authentication returned an invalid session.");
  }
  return {
    user: { id: user.id, name: user.name, email: user.email },
    session: {
      id: session.id,
      ...(typeof session.activeOrganizationId === "string" || session.activeOrganizationId === null
        ? { activeOrganizationId: session.activeOrganizationId }
        : {}),
    },
  };
}

function parseOrganization(value: unknown): HumanOrganization {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.slug !== "string"
  ) {
    throw new Error("Authentication returned an invalid organization.");
  }
  return { id: value.id, name: value.name, slug: value.slug };
}

export const signUpFn = createServerFn({ method: "POST" })
  .validator((data: { name: string; email: string; password: string; returnTo?: string }) => ({
    name: requiredText(data.name, "Name", 100),
    email: email(data.email),
    password: password(data.password),
    callbackURL: safeReturnTo(data.returnTo),
  }))
  .handler(async ({ data }) => {
    await humanAuthRequest({ endpoint: "/sign-up/email", method: "POST", body: data });
    return null;
  });

export const signInFn = createServerFn({ method: "POST" })
  .validator((data: { email: string; password: string }) => ({
    email: email(data.email),
    password: password(data.password),
  }))
  .handler(async ({ data }) => {
    await humanAuthRequest({ endpoint: "/sign-in/email", method: "POST", body: data });
    return null;
  });

export const verifyEmailFn = createServerFn({ method: "POST" })
  .validator((data: { token: string }) => ({ token: verificationToken(data.token) }))
  .handler(async ({ data }) => {
    await humanAuthRequest({
      endpoint: "/verify-email",
      method: "GET",
      query: new URLSearchParams({ token: data.token }),
    });
    return null;
  });

export const loadHumanAuthFn = createServerFn({ method: "GET" }).handler(async () => {
  const session = await humanAuthRequest({ endpoint: "/get-session", method: "GET" });
  const parsedSession = parseSession(session.data);
  if (!parsedSession) return { session: null, organizations: [] as HumanOrganization[] };
  const organizations = await humanAuthRequest({ endpoint: "/organization/list", method: "GET" });
  if (!Array.isArray(organizations.data)) throw new Error("Authentication returned invalid organizations.");
  return { session: parsedSession, organizations: organizations.data.map(parseOrganization) };
});

export const createOrganizationFn = createServerFn({ method: "POST" })
  .validator((data: { name: string; slug: string }) => {
    const slug = requiredText(data.slug, "Workspace slug", 64).toLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      throw new Error("Workspace slug may contain lowercase letters, numbers, and single hyphens.");
    }
    return { name: requiredText(data.name, "Workspace name", 100), slug };
  })
  .handler(async ({ data }) => {
    const response = await humanAuthRequest({ endpoint: "/organization/create", method: "POST", body: data });
    return parseOrganization(response.data);
  });

export const setActiveOrganizationFn = createServerFn({ method: "POST" })
  .validator((data: { organizationId: string }) => ({
    organizationId: opaqueId(data.organizationId, "Organization"),
  }))
  .handler(async ({ data }) => {
    await humanAuthRequest({
      endpoint: "/organization/set-active",
      method: "POST",
      body: data,
    });
    return null;
  });

export const inviteOrganizationMemberFn = createServerFn({ method: "POST" })
  .validator((data: { organizationId: string; email: string }) => ({
    organizationId: opaqueId(data.organizationId, "Organization"),
    email: email(data.email),
    role: "member" as const,
  }))
  .handler(async ({ data }) => {
    await humanAuthRequest({ endpoint: "/organization/invite-member", method: "POST", body: data });
    return null;
  });

export const acceptOrganizationInvitationFn = createServerFn({ method: "POST" })
  .validator((data: { invitationId: string }) => ({
    invitationId: opaqueId(data.invitationId, "Invitation"),
  }))
  .handler(async ({ data }) => {
    await humanAuthRequest({
      endpoint: "/organization/accept-invitation",
      method: "POST",
      body: data,
    });
    return null;
  });

/**
 * A document opened from the workspace has its own session, started from the
 * human session, so every sign-out has to end that one as well.
 */
export const humanSignOutFn = createServerFn({ method: "POST" }).handler(async () => {
  try {
    const session = requireSession();
    await browserClient(session.cookie, session.csrfToken).logoutBrowserSession();
  } catch {
    // No document session, or one the API has already ended. Its cookies are cleared either way.
  }
  clearSession();
  await humanAuthRequest({ endpoint: "/sign-out", method: "POST" });
  return null;
});
