/**
 * Client-safe validation for the signed-in workspace. The rules mirror
 * `src/contracts/operations.ts`, which stays authoritative on the API side.
 */
export type CollaboratorRole = "editor" | "viewer";
export type CredentialMode = "new" | "existing";

export const TITLE_MAX_LENGTH = 500;
export const IDENTIFIER_MAX_LENGTH = 128;
export const REASON_MAX_LENGTH = 500;
export const INITIAL_SECTIONS_LIMIT = 20;
export const INVITE_MIN_SECONDS = 60;
export const INVITE_MAX_SECONDS = 86_400;

/** HTML `pattern` equivalent of the portable identifier contract. */
export const IDENTIFIER_PATTERN = "[A-Za-z0-9][A-Za-z0-9._:\\-]*";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function boundedText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${field} must be ${maxLength} characters or fewer.`);
  return normalized;
}

export function portableIdentifier(value: unknown, field: string): string {
  const identifier = boundedText(value, field, IDENTIFIER_MAX_LENGTH);
  if (!IDENTIFIER.test(identifier)) {
    throw new Error(
      `${field} must start with a letter or number and use only letters, numbers, dots, underscores, colons, and hyphens.`,
    );
  }
  return identifier;
}

/** External agent labels may not claim the server-managed browser namespace. */
export function agentLabel(value: unknown): string {
  const label = portableIdentifier(value, "Agent ID");
  if (label.startsWith("browser:")) throw new Error("Agent ID may not start with browser:.");
  return label;
}

export function documentTitle(value: unknown): string {
  return boundedText(value, "Document title", TITLE_MAX_LENGTH);
}

export function sectionTitle(value: unknown): string {
  return boundedText(value, "Section title", TITLE_MAX_LENGTH);
}

/** Turns the one-title-per-line form field into candidate titles, ignoring blank lines. */
export function splitSectionLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Titles must be unique so that a retried create can tell which sections already exist. */
export function initialSectionTitles(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Initial sections are invalid.");
  if (value.length > INITIAL_SECTIONS_LIMIT) {
    throw new Error(`Add at most ${INITIAL_SECTIONS_LIMIT} initial sections.`);
  }
  const titles = value.map(sectionTitle);
  if (new Set(titles).size !== titles.length) throw new Error("Initial section titles must be unique.");
  return titles;
}

export function collaboratorRole(value: unknown): CollaboratorRole {
  if (value !== "editor" && value !== "viewer") throw new Error("Role must be editor or viewer.");
  return value;
}

export function credentialMode(value: unknown): CredentialMode {
  if (value !== "new" && value !== "existing") throw new Error("Choose a new or existing agent key.");
  return value;
}

export function inviteLifetime(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < INVITE_MIN_SECONDS ||
    value > INVITE_MAX_SECONDS
  ) {
    throw new Error("Invitation lifetime must be between 1 minute and 24 hours.");
  }
  return value;
}

export function auditReason(value: unknown): string {
  return boundedText(value, "Audit reason", REASON_MAX_LENGTH);
}

export interface CreateAttempt {
  title: string;
  operationId: string;
}

/**
 * Retrying an unchanged title reuses its operation ID, so a lost response cannot
 * create a second document. A different title is a different operation.
 */
export function createAttempt(
  previous: CreateAttempt | null,
  title: string,
  randomId: () => string = () => crypto.randomUUID(),
): CreateAttempt {
  return previous?.title === title ? previous : { title, operationId: `web-${randomId()}` };
}

/** Connection template for remote MCP clients. The key stays a placeholder so the snippet is safe to save. */
export function mcpConfigSnippet(agentId: string, tenantId: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        amethyst: {
          type: "http",
          url: "https://<amethyst-api-host>/mcp",
          headers: {
            Authorization: "Bearer <key>",
            "x-amethyst-agent-id": agentId,
            "x-amethyst-tenant-id": tenantId,
          },
        },
      },
    },
    null,
    2,
  );
}
