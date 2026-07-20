export interface HumanAuthRequestContext {
  /** Values in this object must come from the Worker request, never form data. */
  origin?: string;
  cookie?: string;
  clientIp?: string;
}

export interface HumanAuthGatewayOptions {
  apiOrigin: string;
  fetch: (request: Request) => Promise<Response>;
}

export interface HumanAuthGatewayRequest {
  endpoint: string;
  method: "GET" | "POST";
  body?: unknown;
  query?: URLSearchParams;
  requestContext: HumanAuthRequestContext;
}

export class HumanAuthError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HumanAuthError";
  }
}

const ALLOWED_ENDPOINTS = new Set([
  "/accept-invitation",
  "/get-session",
  "/organization/accept-invitation",
  "/organization/create",
  "/organization/invite-member",
  "/organization/list",
  "/organization/set-active",
  "/sign-in/email",
  "/sign-out",
  "/sign-up/email",
  "/verify-email",
]);

const AUTH_COOKIE_PREFIXES = ["better-auth.", "__Secure-better-auth."];
const MAX_AUTH_COOKIE_COUNT = 16;
const MAX_AUTH_COOKIE_BYTES = 8_192;

function isAuthCookie(name: string): boolean {
  return AUTH_COOKIE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function filterAuthCookieHeader(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const cookies = header
    .split(";")
    .map((value) => value.trim())
    .filter((value) => {
      const separator = value.indexOf("=");
      return separator > 0 && isAuthCookie(value.slice(0, separator));
    })
    .slice(0, MAX_AUTH_COOKIE_COUNT);
  const filtered = cookies.join("; ");
  return filtered && filtered.length <= MAX_AUTH_COOKIE_BYTES ? filtered : undefined;
}

function normalizedOrigin(value: string): string {
  const url = new URL(value);
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("API origin must be an origin.");
  return url.origin;
}

export function splitSetCookieHeader(header: string | null): string[] {
  if (!header) return [];
  return header.split(/,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=)/).map((value) => value.trim());
}

function responseCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.();
  const cookies = values
    ? values.flatMap((value) => splitSetCookieHeader(value))
    : splitSetCookieHeader(response.headers.get("set-cookie"));
  return cookies.filter((cookie) => {
    const separator = cookie.indexOf("=");
    return separator > 0 && isAuthCookie(cookie.slice(0, separator));
  });
}

function safeError(status: number): HumanAuthError {
  if (status === 401) {
    return new HumanAuthError("AUTH_INVALID_CREDENTIALS", status, "The email or password is incorrect.");
  }
  if (status === 403) {
    return new HumanAuthError("AUTH_FORBIDDEN", status, "This authentication request is not permitted.");
  }
  if (status === 404) {
    return new HumanAuthError("AUTH_NOT_FOUND", status, "The invitation or session was not found.");
  }
  if (status === 409 || status === 422) {
    return new HumanAuthError(
      "AUTH_CONFLICT",
      status,
      "The request conflicts with the current account state.",
    );
  }
  if (status === 400) {
    return new HumanAuthError("AUTH_INVALID_REQUEST", status, "Check the supplied details and try again.");
  }
  if (status === 429) {
    return new HumanAuthError("AUTH_RATE_LIMITED", status, "Too many attempts. Please try again later.");
  }
  return new HumanAuthError("AUTH_UNAVAILABLE", status, "Authentication is temporarily unavailable.");
}

export function createHumanAuthGateway(options: HumanAuthGatewayOptions) {
  const apiOrigin = normalizedOrigin(options.apiOrigin);

  return {
    async request({ endpoint, method, body, query, requestContext }: HumanAuthGatewayRequest) {
      if (!ALLOWED_ENDPOINTS.has(endpoint)) {
        throw new HumanAuthError("INVALID_AUTH_ENDPOINT", 400, "Invalid authentication endpoint.");
      }

      const url = new URL(`/api/auth${endpoint}`, apiOrigin);
      if (query) url.search = query.toString();
      const headers = new Headers({ accept: "application/json" });
      if (body !== undefined) headers.set("content-type", "application/json");
      if (requestContext.origin) headers.set("origin", requestContext.origin);
      const authCookies = filterAuthCookieHeader(requestContext.cookie);
      if (authCookies) headers.set("cookie", authCookies);
      if (requestContext.clientIp) headers.set("cf-connecting-ip", requestContext.clientIp);

      let response: Response;
      try {
        response = await options.fetch(
          new Request(url, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: "manual",
          }),
        );
      } catch {
        throw new HumanAuthError("AUTH_UNAVAILABLE", 503, "Authentication is temporarily unavailable.");
      }
      const setCookies = responseCookies(response);
      if (!response.ok && response.status >= 400) throw safeError(response.status);

      const contentType = response.headers.get("content-type") ?? "";
      let data: unknown;
      try {
        data = contentType.includes("application/json")
          ? await response.json()
          : response.status === 204
            ? null
            : await response.text();
      } catch {
        throw new HumanAuthError("AUTH_UNAVAILABLE", 503, "Authentication is temporarily unavailable.");
      }
      return {
        data,
        status: response.status,
        location: response.headers.get("location"),
        setCookies,
      };
    },
  };
}
