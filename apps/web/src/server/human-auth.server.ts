import { env as workerEnv } from "cloudflare:workers";
import { getRequestHeader, setResponseHeader } from "@tanstack/react-start/server";
import { createHumanAuthGateway, type HumanAuthGatewayRequest } from "./human-auth-gateway.server";
import { privateResponse } from "./session.server";

const env = workerEnv as unknown as { AMETHYST_API: Fetcher; AMETHYST_API_ORIGIN?: string };
const apiOrigin = env.AMETHYST_API_ORIGIN ?? "https://api.amethyst.internal";
const gateway = createHumanAuthGateway({
  apiOrigin,
  fetch: (request) => env.AMETHYST_API.fetch(request),
});

export async function humanAuthRequest(request: Omit<HumanAuthGatewayRequest, "requestContext">) {
  const response = await gateway.request({
    ...request,
    requestContext: {
      cookie: getRequestHeader("cookie"),
      origin: getRequestHeader("origin"),
      clientIp: getRequestHeader("cf-connecting-ip"),
    },
  });
  if (response.setCookies.length > 0) setResponseHeader("set-cookie", response.setCookies);
  privateResponse();
  return response;
}
