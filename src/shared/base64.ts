/**
 * Byte-array <-> base64 codecs, shared by every place in this codebase that
 * needs to transport opaque bytes (a `BaseVersion` token, a registry salt/key)
 * as a string. Extracted from `registry-do.ts` and `section-do.ts`, which each
 * independently hand-rolled the same `Uint8Array` <-> binary-string <-> `btoa`/
 * `atob` loop.
 */

/** Standard (padded) base64 -- used for tokens embedded in JSON payloads, where URL-safety doesn't matter. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** URL-safe, unpadded base64 -- used for values that may end up in headers/URLs (registry salts/keys). */
export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Inverse of `bytesToBase64Url`: restores standard base64 alphabet/padding before decoding. */
export function base64UrlToBytes(value: string): Uint8Array {
  const standard = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  return base64ToBytes(padded);
}
