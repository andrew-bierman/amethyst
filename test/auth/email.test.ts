import { describe, expect, it, vi } from "vitest";
import { createAuthEmailDelivery } from "../../src/auth/email.ts";

describe("Better Auth email delivery", () => {
  it("sends verification and invitation messages through the Cloudflare binding", async () => {
    const send = vi.fn(async () => ({ messageId: "message-1" }));
    const delivery = createAuthEmailDelivery(
      { send } as unknown as SendEmail,
      "auth@amethyst.example",
      "https://app.amethyst.example",
    );

    await delivery.sendVerificationEmail({
      user: { email: "owner@example.com" },
      token: "verification-token",
      url: "https://api.amethyst.example/api/auth/verify-email?token=verification-token&callbackURL=%2Faccept-invitation%3Fid%3Dinvitation-id",
    });
    await delivery.sendOrganizationInvitation({
      id: "invitation-id",
      email: "member@example.com",
      role: "member",
      organization: { id: "tenant-id", name: "Product Team", slug: "product-team" },
    });

    expect(send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        to: "owner@example.com",
        from: { email: "auth@amethyst.example", name: "Amethyst" },
        subject: "Verify your Amethyst email",
        text: expect.stringContaining("https://app.amethyst.example/verify-email?token=verification-token"),
        html: expect.stringContaining("https://app.amethyst.example/verify-email?token=verification-token"),
      }),
    );
    expect(send.mock.calls[0]![0].text).toContain(
      "returnTo=%2Faccept-invitation%3Fid%3Dinvitation-id",
    );
    expect(send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        to: "member@example.com",
        subject: "Join Product Team on Amethyst",
        text: expect.stringContaining("https://app.amethyst.example/accept-invitation?id=invitation-id"),
        html: expect.stringContaining("https://app.amethyst.example/accept-invitation?id=invitation-id"),
      }),
    );
  });
});
