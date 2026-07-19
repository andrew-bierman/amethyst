import { getRequestHeader, setResponseHeader } from "@tanstack/react-start/server";

const SESSION = "__Host-amethyst_session";
const CSRF = "__Host-amethyst_csrf";
const PRINCIPAL = "__Host-amethyst_principal";

function cookies(): Map<string, string> {
  return new Map(
    (getRequestHeader("cookie") ?? "").split(";").flatMap((part) => {
      const [name, ...value] = part.trim().split("=");
      return name ? [[name, value.join("=")]] : [];
    }),
  );
}

export function requireSession() {
  const jar = cookies();
  const session = jar.get(SESSION);
  const csrfToken = jar.get(CSRF);
  if (!session || !csrfToken) throw new Error("AUTH_REQUIRED");
  const principalId = jar.get(PRINCIPAL);
  if (!principalId) throw new Error("AUTH_REQUIRED");
  return { cookie: `${SESSION}=${session}`, csrfToken, principalId: decodeURIComponent(principalId) };
}

export function establishSession(
  sessionCookie: string,
  csrfToken: string,
  principalId: string,
  maxAge: number,
) {
  const attributes = `Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
  setResponseHeader("set-cookie", [
    `${sessionCookie}; ${attributes}`,
    `${CSRF}=${csrfToken}; ${attributes}`,
    `${PRINCIPAL}=${encodeURIComponent(principalId)}; ${attributes}`,
  ]);
  privateResponse();
}

export function clearSession() {
  const expired = "Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict";
  setResponseHeader("set-cookie", [
    `${SESSION}=; ${expired}`,
    `${CSRF}=; ${expired}`,
    `${PRINCIPAL}=; ${expired}`,
  ]);
  privateResponse();
}

export function privateResponse() {
  setResponseHeader("cache-control", "no-store");
  setResponseHeader("pragma", "no-cache");
}
