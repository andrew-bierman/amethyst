import { treaty } from "@elysia/eden";
import type { AmethystElysiaApp } from "./elysia.ts";

export type AmethystTreatyOptions = Parameters<typeof treaty<AmethystElysiaApp>>[1];

/** Zero-generation, end-to-end typed client for first-party TypeScript adapters. */
export function createAmethystTreaty(origin: string, options?: AmethystTreatyOptions) {
  const url = new URL(origin);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new TypeError("Amethyst Treaty requires HTTPS except for loopback local development.");
  }
  return treaty<AmethystElysiaApp>(url.origin, options);
}
