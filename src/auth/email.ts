import type { OrganizationInvitation, VerificationEmail } from "./better-auth.ts";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeOrigin(origin: string): string {
  const parsed = new URL(origin);
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Amethyst application URL must be an origin.");
  }
  return parsed.origin;
}

function verificationReturnTo(url: string): string {
  const callbackURL = new URL(url).searchParams.get("callbackURL");
  return callbackURL?.startsWith("/") && !callbackURL.startsWith("//") && !callbackURL.includes("\\")
    ? callbackURL
    : "/organizations";
}

export function createAuthEmailDelivery(email: SendEmail, from: string, applicationOrigin: string) {
  const sender = from.trim();
  if (!sender) throw new Error("Amethyst auth email sender is required.");
  const appOrigin = normalizeOrigin(applicationOrigin);

  return {
    async sendVerificationEmail(message: VerificationEmail): Promise<void> {
      const verificationUrl = `${appOrigin}/verify-email?token=${encodeURIComponent(message.token)}&returnTo=${encodeURIComponent(verificationReturnTo(message.url))}`;
      await email.send({
        to: message.user.email,
        from: { email: sender, name: "Amethyst" },
        subject: "Verify your Amethyst email",
        text: `Verify your email to finish joining Amethyst:\n\n${verificationUrl}\n\nIf you did not request this, you can ignore this message.`,
        html: `<p>Verify your email to finish joining Amethyst.</p><p><a href="${escapeHtml(verificationUrl)}">Verify email</a></p><p>If you did not request this, you can ignore this message.</p>`,
      });
    },

    async sendOrganizationInvitation(invitation: OrganizationInvitation): Promise<void> {
      const invitationUrl = `${appOrigin}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;
      await email.send({
        to: invitation.email,
        from: { email: sender, name: "Amethyst" },
        subject: `Join ${invitation.organization.name} on Amethyst`,
        text: `You have been invited to join ${invitation.organization.name} on Amethyst as ${invitation.role}.\n\n${invitationUrl}`,
        html: `<p>You have been invited to join ${escapeHtml(invitation.organization.name)} on Amethyst as ${escapeHtml(invitation.role)}.</p><p><a href="${escapeHtml(invitationUrl)}">Accept invitation</a></p>`,
      });
    },
  };
}
