export type RouteErrorKind = "session-expired" | "not-found" | "tenant-required" | "unavailable" | "unknown";

/** Somewhere the participant can go next. "retry" reloads the failed route in place. */
export type RouteErrorAction = "retry" | "home" | "sign-in" | "organizations";

export interface RouteErrorView {
  kind: RouteErrorKind;
  title: string;
  body: string;
  primaryAction: RouteErrorAction;
}

/**
 * Classification reads the message and nothing else. TanStack Start serializes
 * only an Error's message to the browser, so a `code` or `status` check would
 * pass while rendering on the server and fail during hydration.
 *
 * These strings are fixed, content-free messages from the session guard, the
 * REST API, the SDK client and the human-auth gateway.
 */
const KIND_BY_MESSAGE: ReadonlyMap<string, RouteErrorKind> = new Map<string, RouteErrorKind>([
  ["AUTH_REQUIRED", "session-expired"],
  ["Valid browser session is required.", "session-expired"],
  // Route loaders never submit credentials, so the gateway's 401 can only mean a rejected session.
  ["The email or password is incorrect.", "session-expired"],
  ["The requested resource was not found.", "not-found"],
  ["The invitation or session was not found.", "not-found"],
  ["An active organization membership is required.", "tenant-required"],
  ["Too many attempts. Please try again later.", "unavailable"],
  ["The Amethyst API request failed.", "unavailable"],
  ["The Amethyst API request timed out.", "unavailable"],
  // A proxy or platform failure page reaches the SDK as a body it cannot parse.
  ["The server returned an invalid error response.", "unavailable"],
  ["The server returned invalid JSON.", "unavailable"],
]);

const UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /\b(?:is|are) temporarily (?:disabled|unavailable)\.$/,
  // The browser's own network failures: Chromium, Firefox, then Safari.
  /^Failed to fetch\b/,
  /^NetworkError when attempting to fetch resource\b/,
  /^Load failed$/,
];

const VIEWS: Record<RouteErrorKind, Omit<RouteErrorView, "kind">> = {
  "session-expired": {
    title: "Your session has ended",
    body: "Browser sessions are kept short to protect your documents. Open a new document invitation to keep working, or sign in to your account.",
    primaryAction: "home",
  },
  "not-found": {
    title: "We couldn’t open that",
    body: "It may not exist, or you may no longer have access. Ask the person who invited you for a new invitation.",
    primaryAction: "home",
  },
  "tenant-required": {
    title: "Choose an organization first",
    body: "This page needs an active organization. Choose one you belong to, then come back.",
    primaryAction: "organizations",
  },
  unavailable: {
    title: "Amethyst is unavailable right now",
    body: "We couldn’t reach the service. Check your connection, wait a moment, then try again.",
    primaryAction: "retry",
  },
  unknown: {
    title: "Something went wrong",
    body: "This page couldn’t be loaded. Try again, or go back and open your invitation.",
    primaryAction: "retry",
  },
};

function messageOf(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (typeof error !== "object" || error === null || !("message" in error)) return "";
  return typeof error.message === "string" ? error.message.trim() : "";
}

export function classifyRouteError(error: unknown): RouteErrorKind {
  const message = messageOf(error);
  const kind = KIND_BY_MESSAGE.get(message);
  if (kind) return kind;
  return UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(message)) ? "unavailable" : "unknown";
}

/** Fixed copy for the failure. The original message is never included. */
export function describeRouteError(error: unknown): RouteErrorView {
  const kind = classifyRouteError(error);
  return { kind, ...VIEWS[kind] };
}
