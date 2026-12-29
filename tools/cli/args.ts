/** Dependency-free argument parsing for the Amethyst CLI. */

export type CliCommand =
  | { name: "help" }
  | { name: "docs"; json: boolean }
  | { name: "sections" | "status"; docId: string; json: boolean }
  | { name: "export"; docId: string; output?: string; json: boolean }
  | { name: "import"; file: string; title?: string; operationId?: string; json: boolean }
  | {
      name: "invite";
      docId: string;
      role: "editor" | "viewer";
      expiresInSeconds: number;
      label: string;
      json: boolean;
    };

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const USAGE = `Usage: amethyst <command> [argument] [--flag value]

Commands:
  docs                       List the documents this agent can read
  sections <docId>           List section IDs and titles in order
  status <docId>             Show claimed sections and participant presence
  export <docId>             Print the canonical Markdown; the revision goes to stderr
      -o, --output <file>      Write the Markdown to a file instead of stdout
  import <file>              Create a document from a Markdown file, one section per heading
      --title <title>          Document title (default: the file's only, leading H1)
      --operation-id <id>      Reuse an earlier import's ID to resume it
  invite <docId>             Create a one-time browser invite and print its token
      --role <role>            viewer or editor (default: viewer)
      --expires <duration>     Seconds, or a value such as 30m or 24h (default: 1h)
      --label <label>          Audit label for the invited person (default: cli-invite)

Global flags:
  --json                     Print the result as JSON on stdout
  -h, --help                 Show this help

Environment:
  AMETHYST_URL               Worker origin, for example https://amethyst.example
  AMETHYST_AGENT_ID          Agent label the API key was issued to
  AMETHYST_API_KEY           Agent API key
  AMETHYST_TENANT_ID         Organization ID; omit only for legacy beta keys
`;

type OptionName = "output" | "title" | "operation-id" | "role" | "expires" | "label";
type CommandName = Exclude<CliCommand["name"], "help">;

const COMMANDS: Record<CommandName, { argument?: string; options: readonly OptionName[] }> = {
  docs: { options: [] },
  sections: { argument: "docId", options: [] },
  status: { argument: "docId", options: [] },
  export: { argument: "docId", options: ["output"] },
  import: { argument: "file", options: ["title", "operation-id"] },
  invite: { argument: "docId", options: ["role", "expires", "label"] },
};

const MIN_INVITE_SECONDS = 60;
const MAX_INVITE_SECONDS = 86_400;
const SECONDS_PER_UNIT: Readonly<Record<string, number>> = { "": 1, s: 1, m: 60, h: 3_600 };

export function parseArgs(argv: readonly string[]): CliCommand {
  const { positionals, options, json, help } = tokenize(argv);
  if (help || positionals[0] === "help") return { name: "help" };

  const [name, argument, ...extra] = positionals;
  if (name === undefined) throw new UsageError("A command is required.");
  if (!isCommandName(name)) throw new UsageError(`Unknown command "${name}".`);
  const definition = COMMANDS[name];
  for (const option of options.keys()) {
    if (!(definition.options as readonly string[]).includes(option)) {
      throw new UsageError(`Unknown option --${option} for "${name}".`);
    }
  }
  if (extra.length > 0 || (argument !== undefined && definition.argument === undefined)) {
    throw new UsageError(`Too many arguments for "${name}".`);
  }

  const required = (): string => {
    if (!argument) throw new UsageError(`"${name}" requires <${definition.argument}>.`);
    return argument;
  };
  switch (name) {
    case "docs":
      return { name, json };
    case "sections":
    case "status":
      return { name, docId: required(), json };
    case "export":
      return { name, docId: required(), output: nonEmpty(options, "output"), json };
    case "import":
      return {
        name,
        file: required(),
        title: nonEmpty(options, "title"),
        operationId: nonEmpty(options, "operation-id"),
        json,
      };
    case "invite":
      return {
        name,
        docId: required(),
        role: parseRole(nonEmpty(options, "role") ?? "viewer"),
        expiresInSeconds: parseDuration(nonEmpty(options, "expires") ?? "1h"),
        label: nonEmpty(options, "label") ?? "cli-invite",
        json,
      };
  }
}

function tokenize(argv: readonly string[]) {
  const positionals: string[] = [];
  const options = new Map<string, string>();
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token === "-h" || token === "--help") {
      help = true;
    } else if (token === "--json") {
      json = true;
    } else if (token === "-o" || token.startsWith("--")) {
      const separator = token.indexOf("=");
      const option = token === "-o" ? "output" : token.slice(2, separator === -1 ? undefined : separator);
      let value: string | undefined;
      if (separator === -1) {
        index += 1;
        value = argv[index];
      } else {
        value = token.slice(separator + 1);
      }
      // Reported by name only: a mistyped flag may carry a secret value.
      if (value === undefined || (separator === -1 && value.startsWith("--"))) {
        throw new UsageError(`Option --${option} requires a value.`);
      }
      if (options.has(option)) throw new UsageError(`Option --${option} was given more than once.`);
      options.set(option, value);
    } else if (token.startsWith("-") && token !== "-") {
      throw new UsageError(`Unknown option ${token.slice(0, 2)}.`);
    } else {
      positionals.push(token);
    }
  }
  return { positionals, options, json, help };
}

function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

function nonEmpty(options: Map<string, string>, name: OptionName): string | undefined {
  const value = options.get(name)?.trim();
  if (value === "") throw new UsageError(`Option --${name} must not be empty.`);
  return value;
}

function parseRole(value: string): "editor" | "viewer" {
  if (value !== "editor" && value !== "viewer") {
    throw new UsageError("Option --role must be viewer or editor.");
  }
  return value;
}

function parseDuration(value: string): number {
  const match = /^(\d{1,6})([smh]?)$/.exec(value);
  const seconds = match ? Number(match[1]) * (SECONDS_PER_UNIT[match[2] ?? ""] ?? 1) : Number.NaN;
  if (!(seconds >= MIN_INVITE_SECONDS && seconds <= MAX_INVITE_SECONDS)) {
    throw new UsageError("Option --expires must be between 60 seconds and 24 hours, for example 30m.");
  }
  return seconds;
}
