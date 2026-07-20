import type { Env } from "./types.ts";

export const REQUEST_ID_HEADER = "x-amethyst-request-id";
const STANDARD_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

type RequestSurface = "health" | "auth" | "operator" | "rest" | "mcp" | "unknown";
type RequestOutcome = "success" | "redirect" | "client_error" | "server_error";
type ErrorCategory =
  | "authentication"
  | "authorization"
  | "not_found"
  | "rate_limit"
  | "unavailable"
  | "client"
  | "server";

export interface RequestCompletedEvent {
  schemaVersion: 1;
  event: "http.request.completed";
  requestId: string;
  environment: Env["AMETHYST_ENV"];
  method: string;
  surface: RequestSurface;
  route: string;
  status: number;
  outcome: RequestOutcome;
  errorCategory?: ErrorCategory;
  latencyMs: number;
}

export interface OperationCompletedEvent {
  schemaVersion: 1;
  event: "operation.completed";
  requestId: string;
  layer: "coordinator" | "section";
  operation: "section.update";
  outcome: "success" | "conflict" | "error";
  latencyMs: number;
}

export interface ReconciliationLifecycleEvent {
  schemaVersion: 1;
  event: "reconciliation.lifecycle";
  component: "section_content_publication";
  outcome: "delivered" | "retry_scheduled" | "discarded_wrong_route" | "resync_required";
  attempts: number;
  retryDelayMs?: number;
}

export interface BetaTelemetryCaptureEvent {
  schemaVersion: 1;
  event: "beta.telemetry_capture";
  outcome: "failed";
  requestId?: string;
}

function classifyRoute(pathname: string): Pick<RequestCompletedEvent, "surface" | "route"> {
  if (pathname === "/") return { surface: "health", route: "/" };
  if (pathname === "/mcp") return { surface: "mcp", route: "/mcp" };
  if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) {
    return { surface: "auth", route: "/api/auth/*" };
  }
  if (/^\/admin\/agents\/[^/]+\/api-key$/.test(pathname)) {
    return { surface: "operator", route: "/admin/agents/:agentId/api-key" };
  }
  if (pathname === "/admin/audit/credentials") {
    return { surface: "operator", route: "/admin/audit/credentials" };
  }
  if (pathname === "/admin/audit/browser") {
    return { surface: "operator", route: "/admin/audit/browser" };
  }
  if (pathname === "/admin/beta/exercises" || /^\/admin\/beta\/exercises\/[^/]+$/.test(pathname)) {
    return { surface: "operator", route: "/admin/beta/exercises/:exerciseId" };
  }
  if (pathname === "/api/v1" || pathname.startsWith("/api/v1/")) {
    return { surface: "rest", route: "/api/v1/*" };
  }
  return { surface: "unknown", route: "unmatched" };
}

function classifyOutcome(status: number): Pick<RequestCompletedEvent, "outcome" | "errorCategory"> {
  if (status < 300) return { outcome: "success" };
  if (status < 400) return { outcome: "redirect" };
  if (status === 401) return { outcome: "client_error", errorCategory: "authentication" };
  if (status === 403) return { outcome: "client_error", errorCategory: "authorization" };
  if (status === 404) return { outcome: "client_error", errorCategory: "not_found" };
  if (status === 429) return { outcome: "client_error", errorCategory: "rate_limit" };
  if (status === 503) return { outcome: "server_error", errorCategory: "unavailable" };
  if (status < 500) return { outcome: "client_error", errorCategory: "client" };
  return { outcome: "server_error", errorCategory: "server" };
}

function normalizedMethod(method: string): string {
  return STANDARD_METHODS.has(method) ? method : "OTHER";
}

function logCompletion(
  event:
    | RequestCompletedEvent
    | OperationCompletedEvent
    | ReconciliationLifecycleEvent
    | BetaTelemetryCaptureEvent,
): void {
  try {
    console.info(event);
  } catch {
    // Telemetry must never change request behavior.
  }
}

export function logBetaTelemetryCaptureFailure(requestId?: string): void {
  logCompletion({
    schemaVersion: 1,
    event: "beta.telemetry_capture",
    outcome: "failed",
    ...(requestId ? { requestId } : {}),
  });
}

export function logReconciliationLifecycle(
  outcome: ReconciliationLifecycleEvent["outcome"],
  attempts: number,
  retryDelayMs?: number,
): void {
  logCompletion({
    schemaVersion: 1,
    event: "reconciliation.lifecycle",
    component: "section_content_publication",
    outcome,
    attempts,
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
  });
}

export async function observeOperation<T>(
  requestId: string | undefined,
  layer: OperationCompletedEvent["layer"],
  operation: OperationCompletedEvent["operation"],
  handle: () => Promise<T>,
  classifyOutcome?: (result: T) => OperationCompletedEvent["outcome"],
): Promise<T> {
  if (!requestId) return handle();
  const startedAt = performance.now();
  try {
    const result = await handle();
    logCompletion({
      schemaVersion: 1,
      event: "operation.completed",
      requestId,
      layer,
      operation,
      outcome: classifyOutcome?.(result) ?? "success",
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    });
    return result;
  } catch (error) {
    logCompletion({
      schemaVersion: 1,
      event: "operation.completed",
      requestId,
      layer,
      operation,
      outcome: "error",
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    });
    throw error;
  }
}

function correlateResponse(response: Response, requestId: string): Response {
  try {
    response.headers.set(REQUEST_ID_HEADER, requestId);
    return response;
  } catch {
    // WebSocket upgrade responses cannot be reconstructed with the standard
    // Response constructor. Their event remains correlated server-side.
    if (response.status === 101) return response;
    const headers = new Headers(response.headers);
    headers.set(REQUEST_ID_HEADER, requestId);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export async function observeRequest(
  request: Request,
  env: Env,
  handle: (requestId: string) => Promise<Response>,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const startedAt = performance.now();
  const route = classifyRoute(new URL(request.url).pathname);

  try {
    const response = await handle(requestId);
    const correlatedResponse = correlateResponse(response, requestId);
    logCompletion({
      schemaVersion: 1,
      event: "http.request.completed",
      requestId,
      environment: env.AMETHYST_ENV,
      method: normalizedMethod(request.method),
      ...route,
      status: response.status,
      ...classifyOutcome(response.status),
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    } satisfies RequestCompletedEvent);
    return correlatedResponse;
  } catch {
    const response = Response.json(
      { error: { code: "internal", message: "The operation could not be completed.", retryable: true } },
      { status: 500, headers: { [REQUEST_ID_HEADER]: requestId } },
    );
    logCompletion({
      schemaVersion: 1,
      event: "http.request.completed",
      requestId,
      environment: env.AMETHYST_ENV,
      method: normalizedMethod(request.method),
      ...route,
      status: 500,
      outcome: "server_error",
      errorCategory: "server",
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    } satisfies RequestCompletedEvent);
    return response;
  }
}
