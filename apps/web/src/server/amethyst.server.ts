import { env as workerEnv } from "cloudflare:workers";
import { AmethystClient, exchangeBrowserInvite } from "@amethyst/sdk";

const env = workerEnv as unknown as { AMETHYST_API: Fetcher; AMETHYST_API_ORIGIN?: string };
const API_ORIGIN = env.AMETHYST_API_ORIGIN ?? "https://api.amethyst.internal";
const apiFetch: typeof fetch = (input, init) => env.AMETHYST_API.fetch(new Request(input, init));

export function exchangeInvite(inviteToken: string) {
  return exchangeBrowserInvite({ origin: API_ORIGIN, inviteToken, fetch: apiFetch });
}

export function browserClient(cookie: string, csrfToken: string) {
  return new AmethystClient({
    origin: API_ORIGIN,
    browserSession: { cookie, csrfToken },
    fetch: apiFetch,
  });
}
