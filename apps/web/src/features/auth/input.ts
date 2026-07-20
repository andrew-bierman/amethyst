export function verificationToken(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    throw new Error("Verification token is invalid.");
  }
  if (!/^[A-Za-z0-9._~-]+$/.test(value)) throw new Error("Verification token is invalid.");
  return value;
}

export function safeReturnTo(value: unknown): string {
  return typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\\")
    ? value
    : "/organizations";
}
