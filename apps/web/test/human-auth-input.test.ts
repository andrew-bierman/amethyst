import { describe, expect, it } from "vitest";
import { safeReturnTo, verificationToken } from "../src/features/auth/input";

describe("human auth input", () => {
  it("accepts Better Auth JWT-style verification tokens", () => {
    expect(verificationToken("header.payload.signature")).toBe("header.payload.signature");
  });

  it("rejects tokens containing URL or control syntax", () => {
    expect(() => verificationToken("token&redirect=https://hostile.test")).toThrow(
      "Verification token is invalid.",
    );
    expect(() => verificationToken("token\nheader")).toThrow("Verification token is invalid.");
  });
});

describe("safeReturnTo", () => {
  it("preserves an invitation continuation", () => {
    expect(safeReturnTo("/accept-invitation?id=invite_123")).toBe(
      "/accept-invitation?id=invite_123",
    );
  });

  it.each(["https://evil.test", "//evil.test", "/\\evil", undefined])(
    "rejects unsafe continuation %s",
    (value) => expect(safeReturnTo(value)).toBe("/organizations"),
  );
});
