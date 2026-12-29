import { AmethystApiError, AmethystClient } from "../../packages/sdk/src/index.ts";
import { type CliCommand, parseArgs, USAGE, UsageError } from "./args.ts";
import { EmptyMarkdownError, type MarkdownSection, splitMarkdownIntoSections } from "./markdown-sections.ts";

/** Everything the CLI needs from its host, so this module runs unchanged under Bun and workerd. */
export interface CliIo {
  env: Readonly<Record<string, string | undefined>>;
  fetch: typeof globalThis.fetch;
  readFile(path: string): Promise<string>;
  writeFile(path: string, contents: string): Promise<void>;
  stdout(text: string): void;
  stderr(text: string): void;
}

export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  denied: 3,
  notFound: 4,
  conflict: 5,
  rejected: 6,
  unavailable: 7,
} as const;

type ExitCode = (typeof EXIT)[keyof typeof EXIT];

const API_EXIT_CODES: Record<AmethystApiError["code"], ExitCode> = {
  unauthorized: EXIT.denied,
  forbidden: EXIT.denied,
  tenant_required: EXIT.denied,
  resource_not_found: EXIT.notFound,
  conflict: EXIT.conflict,
  stale_version: EXIT.conflict,
  invalid_request: EXIT.rejected,
  limit_exceeded: EXIT.rejected,
  request_too_large: EXIT.rejected,
  method_not_allowed: EXIT.rejected,
  service_unavailable: EXIT.unavailable,
  internal: EXIT.unavailable,
  configuration_error: EXIT.unavailable,
  invalid_response: EXIT.unavailable,
};

const MAX_TITLE_LENGTH = 500;

/** A local failure whose message is already safe and complete for the terminal. */
class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: ExitCode,
  ) {
    super(message);
    this.name = "CliError";
  }
}

type SectionImportStatus =
  /** Content was written. */
  | "applied"
  /** The heading has no content, so nothing was written. */
  | "empty"
  /** A resumed import found content already there and left it alone. */
  | "existing"
  /** The server rejected the write because the section changed underneath it. */
  | "conflict";

interface ImportedSection {
  sectionId: string;
  title: string;
  status: SectionImportStatus;
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const command = parseArgs(argv);
    if (command.name === "help") {
      io.stdout(USAGE);
      return EXIT.ok;
    }
    return await execute(command, createClient(io), io);
  } catch (error) {
    return reportError(error, io);
  }
}

function execute(
  command: Exclude<CliCommand, { name: "help" }>,
  client: AmethystClient,
  io: CliIo,
): Promise<ExitCode> {
  switch (command.name) {
    case "docs":
      return listDocuments(client, command.json, io);
    case "sections":
      return listSections(client, command.docId, command.json, io);
    case "status":
      return showStatus(client, command.docId, command.json, io);
    case "export":
      return exportDocument(client, command, io);
    case "import":
      return importDocument(client, command, io);
    case "invite":
      return createInvite(client, command, io);
  }
}

function createClient(io: CliIo): AmethystClient {
  const read = (name: string) => io.env[name]?.trim() || undefined;
  const origin = read("AMETHYST_URL");
  const agentId = read("AMETHYST_AGENT_ID");
  const apiKey = read("AMETHYST_API_KEY");
  const missing = [
    ...(origin ? [] : ["AMETHYST_URL"]),
    ...(agentId ? [] : ["AMETHYST_AGENT_ID"]),
    ...(apiKey ? [] : ["AMETHYST_API_KEY"]),
  ];
  if (!origin || !agentId || !apiKey) {
    throw new CliError(`Missing environment variables: ${missing.join(", ")}.`, EXIT.usage);
  }
  try {
    return new AmethystClient({
      origin,
      agentId,
      apiKey,
      tenantId: read("AMETHYST_TENANT_ID"),
      fetch: io.fetch,
    });
  } catch {
    throw new CliError(
      "AMETHYST_URL must be an HTTPS origin without a path (HTTP is accepted only for loopback).",
      EXIT.usage,
    );
  }
}

async function listDocuments(client: AmethystClient, json: boolean, io: CliIo): Promise<ExitCode> {
  const documents = await client.listDocuments();
  if (json) printJson(io, documents);
  else for (const { docId, title } of documents) io.stdout(`${plain(docId)}\t${plain(title)}\n`);
  return EXIT.ok;
}

async function listSections(
  client: AmethystClient,
  docId: string,
  json: boolean,
  io: CliIo,
): Promise<ExitCode> {
  const sections = await client.listSections(docId);
  if (json) printJson(io, sections);
  else for (const { sectionId, title } of sections) io.stdout(`${plain(sectionId)}\t${plain(title)}\n`);
  return EXIT.ok;
}

async function showStatus(
  client: AmethystClient,
  docId: string,
  json: boolean,
  io: CliIo,
): Promise<ExitCode> {
  const [sections, claims, presence] = await Promise.all([
    client.listSections(docId),
    client.readClaims(docId),
    client.getAwarenessState(docId),
  ]);
  if (json) {
    printJson(io, { docId, claims, presence });
    return EXIT.ok;
  }
  const titles = new Map(sections.map(({ sectionId, title }) => [sectionId, title]));
  const describe = (sectionId: string | null) =>
    sectionId === null ? "-" : plain(titles.get(sectionId) ?? sectionId);
  io.stdout(`Claims: ${claims.length}\n`);
  for (const claim of claims) {
    const cells = [describe(claim.sectionId), plain(claim.agentId), `since ${timestamp(claim.claimedAt)}`];
    io.stdout(`  ${cells.join("\t")}\n`);
  }
  io.stdout(`Presence: ${presence.length}\n`);
  for (const entry of presence) {
    const lastSeen = `last seen ${timestamp(entry.lastSeenAt)}`;
    const cells = [plain(entry.agentId), entry.status, describe(entry.currentSectionId), lastSeen];
    io.stdout(`  ${cells.join("\t")}\n`);
  }
  return EXIT.ok;
}

async function exportDocument(
  client: AmethystClient,
  command: Extract<CliCommand, { name: "export" }>,
  io: CliIo,
): Promise<ExitCode> {
  const { docId, output, json } = command;
  const projection = await client.getMarkdownProjection(docId);
  const markdown = `${projection.markdown}\n`;
  if (output !== undefined) {
    try {
      await io.writeFile(output, markdown);
    } catch {
      throw new CliError(`Could not write ${plain(output)}.`, EXIT.failure);
    }
  }
  if (json) {
    const { revision, manifest } = projection;
    printJson(io, { docId, revision, manifest, ...(output === undefined ? { markdown } : { output }) });
    return EXIT.ok;
  }
  if (output === undefined) io.stdout(markdown);
  io.stderr(`revision ${plain(projection.revision)}\n`);
  return EXIT.ok;
}

async function importDocument(
  client: AmethystClient,
  command: Extract<CliCommand, { name: "import" }>,
  io: CliIo,
): Promise<ExitCode> {
  const { file, json } = command;
  let source: string;
  try {
    source = await io.readFile(file);
  } catch {
    throw new CliError(`Could not read ${plain(file)}.`, EXIT.failure);
  }

  const split = splitMarkdownIntoSections(source);
  const title = command.title ?? split.title;
  if (title === undefined) {
    throw new UsageError("The file has no single leading H1 to use as the document title; pass --title.");
  }
  // Checked before the first write so a bad heading cannot leave half a document behind.
  const oversized = [title, ...split.sections.map((section) => section.title)].find(
    (candidate) => candidate.length > MAX_TITLE_LENGTH,
  );
  if (oversized !== undefined) {
    throw new CliError(
      `A title exceeds ${MAX_TITLE_LENGTH} characters: "${plain(oversized.slice(0, 60))}...".`,
      EXIT.rejected,
    );
  }

  const operationId = command.operationId ?? `cli-import-${crypto.randomUUID()}`;
  const imported: ImportedSection[] = [];
  let docId: string;
  let created = false;
  try {
    ({ docId } = await client.createDocument({ title, operationId }));
    created = true;
    await importSections(client, docId, split.sections, (section) => {
      imported.push(section);
      if (!json) io.stderr(`${section.status}\t${plain(section.title)}\n`);
    });
  } catch (error) {
    // A create request that was refused outright left nothing to resume. One
    // that failed in transit may still have been committed by the server.
    if (error instanceof AmethystApiError && (created || error.retryable)) {
      io.stderr(
        `Import stopped after ${imported.length} of ${split.sections.length} sections. ` +
          `Resume with --operation-id ${plain(operationId)}\n`,
      );
    }
    throw error;
  }

  const conflicts = imported.filter((section) => section.status === "conflict");
  if (json) printJson(io, { docId, title, operationId, sections: imported });
  else io.stdout(`${plain(docId)}\n`);
  if (conflicts.length > 0) {
    io.stderr(
      `${conflicts.length} section(s) were not written because their content changed: ` +
        `${conflicts.map((section) => plain(section.title)).join(", ")}\n`,
    );
    return EXIT.conflict;
  }
  return EXIT.ok;
}

/**
 * Section creation is not idempotent on the server. Replaying an operation ID
 * therefore continues from the sections that already exist, and only when they
 * are the start of this same file.
 */
async function importSections(
  client: AmethystClient,
  docId: string,
  sections: MarkdownSection[],
  onSection: (section: ImportedSection) => void,
): Promise<void> {
  const existing = await client.listSections(docId);
  if (existing.some(({ title }, index) => title !== sections[index]?.title)) {
    throw new CliError(
      `Document ${plain(docId)} already has sections that do not match this file.`,
      EXIT.conflict,
    );
  }

  let afterSectionId: string | undefined;
  for (const [index, section] of sections.entries()) {
    const { sectionId } =
      existing[index] ?? (await client.createSection(docId, { title: section.title, afterSectionId }));
    afterSectionId = sectionId;
    const status = await writeSection(client, docId, sectionId, section.markdown);
    onSection({ sectionId, title: section.title, status });
  }
}

async function writeSection(
  client: AmethystClient,
  docId: string,
  sectionId: string,
  markdown: string,
): Promise<SectionImportStatus> {
  if (markdown === "") return "empty";
  const current = await client.readSection(docId, sectionId);
  if (current.markdown.trim() !== "") return "existing";
  const { status } = await client.updateSection(docId, sectionId, {
    markdown,
    baseVersion: current.baseVersion,
  });
  return status;
}

async function createInvite(
  client: AmethystClient,
  command: Extract<CliCommand, { name: "invite" }>,
  io: CliIo,
): Promise<ExitCode> {
  const { docId, role, expiresInSeconds, label, json } = command;
  const invite = await client.createBrowserInvite(docId, { principalId: label, role, expiresInSeconds });
  if (json) {
    printJson(io, { docId, role, ...invite });
    return EXIT.ok;
  }
  io.stdout(`${plain(invite.inviteToken)}\n`);
  io.stderr(`One-time ${role} invite, expires ${timestamp(invite.expiresAt)}\n`);
  return EXIT.ok;
}

function reportError(error: unknown, io: CliIo): ExitCode {
  if (error instanceof UsageError) {
    io.stderr(`amethyst: ${plain(error.message)} Run "amethyst --help" for usage.\n`);
    return EXIT.usage;
  }
  if (error instanceof CliError) {
    io.stderr(`amethyst: ${error.message}\n`);
    return error.exitCode;
  }
  if (error instanceof EmptyMarkdownError) {
    io.stderr(`amethyst: ${error.message}\n`);
    return EXIT.rejected;
  }
  if (error instanceof AmethystApiError) {
    const hint = error.retryable ? " This may succeed if retried." : "";
    io.stderr(`amethyst: ${plain(error.message)} (${error.code})${hint}\n`);
    return API_EXIT_CODES[error.code];
  }
  // Unexpected errors can carry request details, so their text is withheld.
  io.stderr("amethyst: An unexpected error occurred.\n");
  return EXIT.failure;
}

function printJson(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function timestamp(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

/** Titles and agent labels come from other participants; keep them from controlling the terminal. */
function plain(text: string): string {
  return text.replace(/\p{Cc}+/gu, " ");
}
