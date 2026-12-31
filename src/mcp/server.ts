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

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import { ApplicationError } from "../application/errors.ts";
import { AmethystApplication, apiKeyCaller } from "../application/operations.ts";
import { type TenantId, tenantIdSchema } from "../auth/tenant.ts";
import type { ChangeNotification } from "../durable-objects/section-do.ts";
import type { Env } from "../types.ts";

/** Per-session auth context threaded onto this DO via `ctx.props` (see the module comment). */
interface AmethystMcpProps extends Record<string, unknown> {
  callerAgentId: string;
  tenantId: TenantId;
}

/** Bounded long-poll window for `subscribe` (see its registration below for why this shape was chosen). */
const DEFAULT_SUBSCRIBE_WAIT_MS = 25_000;
const MAX_SUBSCRIBE_WAIT_MS = 60_000;

/** Exported so discovery-contract tests cannot drift from registration copy. */
export const UPDATE_SECTION_DESCRIPTION =
  "Merges Markdown against the baseVersion returned by read_section. Returns status=applied with the merged markdown/baseVersion, or status=conflict with code=overlapping_changes, recovery=re_read_and_retry, and the unchanged current markdown/baseVersion. On conflict, re-read/reconcile intent and retry. A baseVersion outside retained history fails with BaseVersionTooStaleError and also requires read_section before retrying.";

function textResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

function errorResult(error: { code: string; message: string; retryable: boolean }) {
  return { content: [{ type: "text" as const, text: JSON.stringify(error) }], isError: true as const };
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
    return errorResult(
      err instanceof ApplicationError
        ? { code: err.category, message: err.message, retryable: err.retryable }
        : { code: "internal", message: "The operation could not be completed.", retryable: true },
    );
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

  #application(): AmethystApplication {
    return new AmethystApplication(this.env);
  }

  #tenantId(): TenantId {
    const tenant = tenantIdSchema.safeParse(this.props?.tenantId);
    if (!tenant.success) throw new Error("Amethyst MCP session is missing an authenticated tenant.");
    return tenant.data;
  }

  #caller() {
    return apiKeyCaller(this.#callerAgentId(), this.#tenantId(), undefined, "mcp");
  }

  async init(): Promise<void> {
    // --- resources ----------------------------------------------------
    // Authenticated via the same session props as tools: every read/list
    // goes through AmethystApplication with this.#caller(), so a resource
    // never leaks a document or section to a non-collaborator.
    this.server.registerResource(
      "document",
      new ResourceTemplate("amethyst://documents/{docId}", {
        list: async () => {
          const docs = await this.#application().listDocuments(this.#caller());
          return {
            resources: docs.map((doc) => ({
              uri: `amethyst://documents/${doc.docId}`,
              name: doc.title,
              mimeType: "application/json",
            })),
          };
        },
      }),
      {
        title: "Document metadata",
        description: "Title, section count and collaborators for one document (never section content).",
        mimeType: "application/json",
      },
      async (_uri, variables) => {
        const metadata = await this.#application().getDocumentMetadata(
          { docId: variables.docId },
          this.#caller(),
        );
        return {
          contents: [
            {
              uri: `amethyst://documents/${variables.docId}`,
              mimeType: "application/json",
              text: JSON.stringify(metadata),
            },
          ],
        };
      },
    );

    this.server.registerResource(
      "section",
      new ResourceTemplate("amethyst://documents/{docId}/sections/{sectionId}", {
        list: async () => {
          const resources: { uri: string; name: string; mimeType: string }[] = [];
          for (const doc of await this.#application().listDocuments(this.#caller())) {
            try {
              const sections = await this.#application().listSections({ docId: doc.docId }, this.#caller());
              for (const section of sections) {
                resources.push({
                  uri: `amethyst://documents/${doc.docId}/sections/${section.sectionId}`,
                  name: section.title,
                  mimeType: "text/markdown",
                });
              }
            } catch {
              // A stale registry entry must not hide every other section.
            }
          }
          return { resources };
        },
      }),
      {
        title: "Section markdown",
        description: "One section's markdown content, readable only by collaborators.",
        mimeType: "text/markdown",
      },
      async (_uri, variables) => {
        const section = await this.#application().readSection(
          { docId: variables.docId, sectionId: variables.sectionId },
          this.#caller(),
        );
        return {
          contents: [
            {
              uri: `amethyst://documents/${variables.docId}/sections/${variables.sectionId}`,
              mimeType: "text/markdown",
              text: section.markdown,
            },
          ],
        };
      },
    );

    // --- prompts -------------------------------------------------------
    this.server.registerPrompt(
      "review_section",
      {
        title: "Review a section",
        description:
          "Read one section and review it for correctness, clarity and consistency with the rest of the document.",
        argsSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Review section ${sectionId} of document ${docId}: call read_section first, then report concrete issues with suggested fixes. Do not edit the section unless asked.`,
            },
          },
        ],
      }),
    );
    this.server.registerPrompt(
      "edit_section",
      {
        title: "Edit a section",
        description:
          "Claim a section, read its current baseVersion, then update it with update_section using that baseVersion.",
        argsSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Edit section ${sectionId} of document ${docId}: call claim_section, then read_section to get the current baseVersion, make the requested change, and call update_section with that baseVersion. On a conflict, re-read and retry.`,
            },
          },
        ],
      }),
    );
    this.server.registerPrompt(
      "coordinate_document",
      {
        title: "Coordinate a document",
        description:
          "Survey a document's sections, claims and presence before deciding who should edit what.",
        argsSchema: { docId: z.string() },
      },
      async ({ docId }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Coordinate document ${docId}: call list_sections, read_claims and get_awareness_state, then propose a division of work that avoids two agents editing the same section.`,
            },
          },
        ],
      }),
    );

    // --- documents.ts (U7) ---------------------------------------------

    this.server.registerTool(
      "create_document",
      {
        description:
          "Creates a document idempotently. Reuse operationId when retrying an interrupted request.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { title: z.string(), operationId: z.string() },
      },
      async ({ title, operationId }) =>
        runTool(() => this.#application().createDocument({ title, operationId }, this.#caller())),
    );

    this.server.registerTool(
      "list_documents",
      {
        description: "Lists the documents the calling agent collaborates on (R15) -- docId and title only.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {},
      },
      async () => runTool(() => this.#application().listDocuments(this.#caller())),
    );

    this.server.registerTool(
      "get_document_metadata",
      {
        description:
          "Returns a document's title, section count, and collaborator list. Never section content.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => this.#application().getDocumentMetadata({ docId }, this.#caller())),
    );

    this.server.registerTool(
      "add_collaborator",
      {
        description:
          "Adds an agent to a document's collaborator list. Only an existing collaborator may call this.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          docId: z.string(),
          agentId: z.string(),
          role: z.enum(["editor", "viewer"]).optional(),
        },
      },
      async ({ docId, agentId, role }) =>
        runTool(async () => {
          await this.#application().addCollaborator({ docId, agentId, role }, this.#caller());
          return { docId, agentId, added: true };
        }),
    );

    this.server.registerTool(
      "remove_collaborator",
      {
        description: "Removes a collaborator. Owner authority is required and the last owner is protected.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), agentId: z.string() },
      },
      async ({ docId, agentId }) =>
        runTool(async () => {
          await this.#application().removeCollaborator({ docId, agentId }, this.#caller());
          return { docId, agentId, removed: true };
        }),
    );

    this.server.registerTool(
      "transfer_ownership",
      {
        description: "Explicitly transfers sole ownership to an existing collaborator.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), newOwnerAgentId: z.string() },
      },
      async ({ docId, newOwnerAgentId }) =>
        runTool(async () => {
          await this.#application().transferOwnership({ docId, newOwnerAgentId }, this.#caller());
          return { docId, newOwnerAgentId, transferred: true };
        }),
    );

    // --- sections.ts (U7) ------------------------------------------------

    this.server.registerTool(
      "list_sections",
      {
        description: "Lists a document's sections -- IDs and titles only, never content (R6).",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => this.#application().listSections({ docId }, this.#caller())),
    );

    this.server.registerTool(
      "read_section",
      {
        description:
          "Returns exactly one section's markdown content and its opaque baseVersion cursor. Sibling sections are never included (R5).",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(() => this.#application().readSection({ docId, sectionId }, this.#caller())),
    );

    this.server.registerTool(
      "create_section",
      {
        description: "Creates a new section, optionally immediately after an existing sectionId.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), title: z.string(), afterSectionId: z.string().optional() },
      },
      async ({ docId, title, afterSectionId }) =>
        runTool(() => this.#application().createSection({ docId, title, afterSectionId }, this.#caller())),
    );

    this.server.registerTool(
      "update_section",
      {
        description: UPDATE_SECTION_DESCRIPTION,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          docId: z.string(),
          sectionId: z.string(),
          markdown: z.string(),
          baseVersion: z.string(),
        },
      },
      async ({ docId, sectionId, markdown, baseVersion }) =>
        runTool(() =>
          this.#application().updateSection({ docId, sectionId, markdown, baseVersion }, this.#caller()),
        ),
    );

    this.server.registerTool(
      "delete_section",
      {
        description: "Removes a section from the document's section index.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(async () => {
          await this.#application().deleteSection({ docId, sectionId }, this.#caller());
          return { docId, sectionId, deleted: true };
        }),
    );

    // --- coordination.ts (U7) --------------------------------------------

    this.server.registerTool(
      "claim_section",
      {
        description:
          "Advisory claim on a section (R7) -- a signal, not a lock; never blocks a concurrent write.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(async () => {
          await this.#application().claimSection({ docId, sectionId }, this.#caller());
          return { docId, sectionId, claimed: true };
        }),
    );

    this.server.registerTool(
      "release_section",
      {
        description: "Releases the calling agent's claim on a section, if any (idempotent).",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), sectionId: z.string() },
      },
      async ({ docId, sectionId }) =>
        runTool(async () => {
          await this.#application().releaseSection({ docId, sectionId }, this.#caller());
          return { docId, sectionId, released: true };
        }),
    );

    this.server.registerTool(
      "read_claims",
      {
        description: "Current claim state across every claimed section in the document (R8).",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => this.#application().readClaims({ docId }, this.#caller())),
    );

    this.server.registerTool(
      "get_awareness_state",
      {
        description:
          "Document-wide presence: who's connected and which section each agent is currently on (R9).",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) => runTool(() => this.#application().getAwarenessState({ docId }, this.#caller())),
    );

    this.server.registerTool(
      "heartbeat",
      {
        description: "Registers/refreshes the calling agent's presence on a document (R9).",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string() },
      },
      async ({ docId }) =>
        runTool(async () => {
          await this.#application().heartbeat({ docId }, this.#caller());
          return { docId, ok: true };
        }),
    );

    // --- change-awareness.ts (U6, wired in here per U7) ------------------

    this.server.registerTool(
      "get_diff_since",
      {
        description:
          "Markdown-level unified diff of what changed in a section since a given baseVersion (R11). Fails with BaseVersionTooStaleError if baseVersion predates the section's compaction retention window -- call read_section again and retry with the fresh baseVersion.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: { docId: z.string(), sectionId: z.string(), baseVersion: z.string() },
      },
      async ({ docId, sectionId, baseVersion }) =>
        runTool(async () => {
          const diff = await this.#application().getDiffSince(
            { docId, sectionId, baseVersion },
            this.#caller(),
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
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        inputSchema: {
          docId: z.string(),
          sectionId: z.string(),
          waitMs: z.number().int().positive().max(MAX_SUBSCRIBE_WAIT_MS).optional(),
        },
      },
      async ({ docId, sectionId, waitMs }, extra) =>
        runTool(async () => {
          const stream = await this.#application().subscribe({ docId, sectionId }, this.#caller());
          const iterator = stream[Symbol.asyncIterator]();
          const notifications: ChangeNotification[] = [];
          const deadline = Date.now() + (waitMs ?? DEFAULT_SUBSCRIBE_WAIT_MS);
          const signal = extra.signal;
          let onAbort: (() => void) | undefined;
          const abortPromise = new Promise<IteratorResult<ChangeNotification>>((resolve) => {
            if (!signal) return;
            onAbort = () => resolve({ value: undefined, done: true });
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          });
          try {
            while (!signal?.aborted && Date.now() < deadline) {
              const remaining = deadline - Date.now();
              let timer: ReturnType<typeof setTimeout> | undefined;
              const timeout = new Promise<IteratorResult<ChangeNotification>>((resolve) => {
                timer = setTimeout(() => resolve({ value: undefined, done: true }), remaining);
              });
              const result = await Promise.race([iterator.next(), timeout, abortPromise]);
              if (timer !== undefined) clearTimeout(timer);
              if (result.done) break;
              notifications.push(result.value);
              await extra.sendNotification({
                method: "notifications/message",
                params: { level: "info", data: result.value },
              });
            }
          } finally {
            if (signal && onAbort) signal.removeEventListener("abort", onAbort);
            await iterator.return?.();
          }
          return { notifications };
        }),
    );
  }
}
