/**
 * The Amethyst MCP server (U7): registers the full PRD tool surface
 * (documents, sections, coordination, change-awareness) on Cloudflare's
 * Agents SDK `McpAgent` (KTD7), Streamable HTTP transport.
 *
 * Auth (KTD9) happens entirely OUTSIDE this class, in `src/index.ts`'s
 * Worker `fetch` handler: it calls `authenticateRequest` (`src/mcp/auth.ts`)
 * before ever routing to this DO, and on success threads the resolved
 * `callerAgentId` onto this MCP session's Durable Object via
 * `ctx.props` -- the same mechanism the Agents SDK's own
 * `getAgentByName(namespace, name, { props: ctx.props })` call (inside
 * `McpAgent.serve()`) reads, and the same one `OAuthProvider` uses for its
 * OAuth-based auth model. Every tool handler below reads
 * `this.props.callerAgentId` -- it never sees a raw API key.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import type { ChangeNotification } from "../durable-objects/section-do.ts";
import type { Env } from "../types.ts";
import {
  getDiffSince as getDiffSinceSection,
  subscribe as subscribeToSection,
} from "./tools/change-awareness.ts";
import {
  claimSection,
  getAwarenessState,
  heartbeat,
  readClaims,
  releaseSection,
} from "./tools/coordination.ts";
import { addCollaborator, createDocument, getDocumentMetadata, listDocuments } from "./tools/documents.ts";
import { createSection, deleteSection, listSections, readSection, updateSection } from "./tools/sections.ts";

/** Per-session auth context threaded onto this DO via `ctx.props` (see the module comment). */
interface AmethystMcpProps extends Record<string, unknown> {
  callerAgentId: string;
}

/** Bounded long-poll window for `subscribe` (see its registration below for why this shape was chosen). */
const DEFAULT_SUBSCRIBE_WAIT_MS = 25_000;
const MAX_SUBSCRIBE_WAIT_MS = 60_000;

function textResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

/**
 * Runs a tool body, converting any thrown error (`DocumentNotFoundError`,
 * `SectionNotFoundError`, `NotCollaboratorError`, or anything else) into a
 * clear MCP tool-error result instead of letting it crash the handler --
 * "unknown docId/sectionId returns a clear not-found error, not a crash"
 * applies to every tool uniformly via this one wrapper.
 */
async function runTool<T>(fn: () => Promise<T>) {
  try {
    return textResult(await fn());
  } catch (err) {
    const label = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return errorResult(label);
  }
}

export class AmethystMcpServer extends McpAgent<Env, unknown, AmethystMcpProps> {
  server = new McpServer({ name: "amethyst", version: "0.1.0" });

  /** Reads the identity resolved by `authenticateRequest` (`src/index.ts`). Throws (surfaced as a tool error, per `runTool`) if a session somehow reaches a tool call without it -- this should be unreachable given the Worker-level auth gate, but fails loud rather than silently proxying an empty caller id into a DO call. */
  #callerAgentId(): string {
    const id = this.props?.callerAgentId;
    if (!id) {
      throw new Error("Amethyst MCP session is missing an authenticated agent identity.");
    }
    return id;
  }

  async init(): Promise<void> {
    // --- documents.ts (U7) ---------------------------------------------

    this.server.registerTool(
      "create_document",
      {
        description:
          "Creates a new Amethyst document, registering the caller as its first collaborator. Returns the new docId and title.",
        inputSchema: { title: z.string() },
      },
      async ({ title }) => runTool(() => createDocument(this.env, title, this.#callerAgentId())),
    );

    this.server.registerTool(
      "list_documents",
      {
        description: "Lists the documents the calling agent collaborates on (R15) -- docId and title only.",
        inputSchema: {},
      },
      async () => runTool(() => listDocuments(this.env, this.#callerAgentId())),
    );

    this.server.registerTool(
      "get_document_metadata",
      {
        description:
          "Returns a document's title, section count, and collaborator list. Never section content.",
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => getDocumentMetadata(this.env, docId, this.#callerAgentId())),
    );

    this.server.registerTool(
      "add_collaborator",
      {
        description:
          "Adds an agent to a document's collaborator list. Only an existing collaborator may call this.",
        inputSchema: { docId: z.string(), agentId: z.string() },
      },
      async ({ docId, agentId }) =>
        runTool(async () => {
          await addCollaborator(this.env, docId, agentId, this.#callerAgentId());
          return { docId, agentId, added: true };
        }),
    );

    // --- sections.ts (U7) ------------------------------------------------

    this.server.registerTool(
      "list_sections",
      {
        description: "Lists a document's sections -- IDs and titles only, never content (R6).",
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => listSections(this.env, docId, this.#callerAgentId())),
    );

    this.server.registerTool(
      "read_section",
      {
        description:
          "Returns exactly one section's markdown content and its opaque baseVersion cursor. Sibling sections are never included (R5).",
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(() => readSection(this.env, docId, sectionId, this.#callerAgentId())),
    );

    this.server.registerTool(
      "create_section",
      {
        description: "Creates a new section, optionally immediately after an existing sectionId.",
        inputSchema: { docId: z.string(), title: z.string(), afterSectionId: z.string().optional() },
      },
      async ({ docId, title, afterSectionId }) =>
        runTool(() => createSection(this.env, docId, title, afterSectionId, this.#callerAgentId())),
    );

    this.server.registerTool(
      "update_section",
      {
        description:
          "Merges new markdown into a section, anchored to the baseVersion the caller last read (KTD3). Returns the merged {markdown, baseVersion} and converges without a server-side tie-break. If baseVersion predates the section's compaction retention window, the call fails with BaseVersionTooStaleError -- call read_section again and retry with the fresh baseVersion.",
        inputSchema: {
          docId: z.string(),
          sectionId: z.string(),
          markdown: z.string(),
          baseVersion: z.string(),
        },
      },
      async ({ docId, sectionId, markdown, baseVersion }) =>
        runTool(() =>
          updateSection(this.env, docId, sectionId, markdown, baseVersion, this.#callerAgentId()),
        ),
    );

    this.server.registerTool(
      "delete_section",
      {
        description: "Removes a section from the document's section index.",
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(async () => {
          await deleteSection(this.env, docId, sectionId, this.#callerAgentId());
          return { docId, sectionId, deleted: true };
        }),
    );

    // --- coordination.ts (U7) --------------------------------------------

    this.server.registerTool(
      "claim_section",
      {
        description:
          "Advisory claim on a section (R7) -- a signal, not a lock; never blocks a concurrent write.",
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(async () => {
          await claimSection(this.env, docId, sectionId, this.#callerAgentId());
          return { docId, sectionId, claimed: true };
        }),
    );

    this.server.registerTool(
      "release_section",
      {
        description: "Releases the calling agent's claim on a section, if any (idempotent).",
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(async () => {
          await releaseSection(this.env, docId, sectionId, this.#callerAgentId());
          return { docId, sectionId, released: true };
        }),
    );

    this.server.registerTool(
      "read_claims",
      {
        description: "Current claim state across every claimed section in the document (R8).",
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => readClaims(this.env, docId, this.#callerAgentId())),
    );

    this.server.registerTool(
      "get_awareness_state",
      {
        description:
          "Document-wide presence: who's connected and which section each agent is currently on (R9).",
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => getAwarenessState(this.env, docId, this.#callerAgentId())),
    );

    this.server.registerTool(
      "heartbeat",
      {
        description: "Registers/refreshes the calling agent's presence on a document (R9).",
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) =>
        runTool(async () => {
          await heartbeat(this.env, docId, this.#callerAgentId());
          return { docId, ok: true };
        }),
    );

    // --- change-awareness.ts (U6, wired in here per U7) ------------------

    this.server.registerTool(
      "get_diff_since",
      {
        description:
          "Markdown-level unified diff of what changed in a section since a given baseVersion (R11). Fails with BaseVersionTooStaleError if baseVersion predates the section's compaction retention window -- call read_section again and retry with the fresh baseVersion.",
        inputSchema: { docId: z.string(), sectionId: z.string(), baseVersion: z.string() },
      },
      async ({ docId, sectionId, baseVersion }) =>
        runTool(async () => {
          const diff = await getDiffSinceSection(
            this.env,
            docId,
            sectionId,
            baseVersion,
            this.#callerAgentId(),
          );
          return { diff };
        }),
    );

    this.server.registerTool(
      "subscribe",
      {
        description:
          "Watches a section for change notifications (R10). MCP tool calls are request/response, not an " +
          "open-ended stream, so this call blocks for up to `waitMs` (default 25000ms, capped at 60000ms): " +
          "each notification received during the wait is both pushed immediately as an MCP logging " +
          "notification (for a client watching the session's SSE stream live) AND accumulated into the final " +
          "result's `notifications` array. Returns `{notifications: []}` (not an error) if none arrive before " +
          "the deadline. Call again to keep watching.",
        inputSchema: {
          docId: z.string(),
          sectionId: z.string(),
          waitMs: z.number().int().positive().max(MAX_SUBSCRIBE_WAIT_MS).optional(),
        },
      },
      async ({ docId, sectionId, waitMs }, extra) =>
        runTool(async () => {
          const stream = await subscribeToSection(this.env, docId, sectionId, this.#callerAgentId());
          const iterator = stream[Symbol.asyncIterator]();
          const notifications: ChangeNotification[] = [];
          const deadline = Date.now() + (waitMs ?? DEFAULT_SUBSCRIBE_WAIT_MS);

          try {
            while (Date.now() < deadline) {
              const remaining = deadline - Date.now();
              let timer: ReturnType<typeof setTimeout> | undefined;
              const timeout = new Promise<IteratorResult<ChangeNotification>>((resolve) => {
                timer = setTimeout(() => resolve({ value: undefined, done: true }), remaining);
              });
              const result = await Promise.race([iterator.next(), timeout]);
              clearTimeout(timer);
              if (result.done) break;

              notifications.push(result.value);
              await extra.sendNotification({
                method: "notifications/message",
                params: { level: "info", data: result.value },
              });
            }
          } finally {
            await iterator.return?.();
          }

          return { notifications };
        }),
    );
  }
}
