import { z } from "zod";

export type ApplicationErrorCategory =
  | "invalid_request"
  | "forbidden"
  | "resource_not_found"
  | "stale_version"
  | "conflict"
  | "limit_exceeded"
  | "service_unavailable"
  | "internal";

export class ApplicationError extends Error {
  constructor(
    readonly category: ApplicationErrorCategory,
    message: string,
    readonly retryable = false,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ApplicationError";
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

/**
 * Maps domain failures to a transport-stable, content-free contract. Missing
 * and unauthorized protected resources intentionally collapse to the same
 * category and message, preventing document enumeration.
 */
export function toApplicationError(error: unknown): ApplicationError {
  if (error instanceof ApplicationError) return error;
  if (error instanceof z.ZodError) {
    return new ApplicationError("invalid_request", "The request is invalid.", false, error);
  }
  const name = errorName(error);
  if (["DocumentNotFoundError", "NotCollaboratorError", "InsufficientCapabilityError"].includes(name)) {
    return new ApplicationError("resource_not_found", "The requested resource was not found.", false, error);
  }
  if (["SectionNotFoundError"].includes(name)) {
    return new ApplicationError("resource_not_found", "The requested resource was not found.", false, error);
  }
  if (["BaseVersionTooStaleError"].includes(name)) {
    return new ApplicationError(
      "stale_version",
      "The base version is no longer retained; re-read and retry.",
      true,
      error,
    );
  }
  if (["OverlappingChangesError", "MarkdownConflictError"].includes(name)) {
    return new ApplicationError(
      "conflict",
      "The update conflicts with current content; re-read and retry.",
      true,
      error,
    );
  }
  if (name === "ProjectionChangedError") {
    return new ApplicationError(
      "conflict",
      "The document changed while it was being read; retry.",
      true,
      error,
    );
  }
  if (["DocumentSectionLimitError", "SectionSizeLimitError"].includes(name)) {
    return new ApplicationError(
      "limit_exceeded",
      "The configured resource limit was exceeded.",
      false,
      error,
    );
  }
  if (name === "LastOwnerError") {
    return new ApplicationError(
      "conflict",
      "Transfer ownership before removing the last owner.",
      false,
      error,
    );
  }
  if (name === "InvalidRoleAssignmentError") {
    return new ApplicationError(
      "invalid_request",
      "Owner role requires explicit ownership transfer.",
      false,
      error,
    );
  }
  return new ApplicationError("internal", "The operation could not be completed.", true, error);
}

export async function executeApplicationOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toApplicationError(error);
  }
}
