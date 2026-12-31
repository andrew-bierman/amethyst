import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.ts";

let sequence = 0;

interface ConnectedClient {
  client: Client;
  transport: StreamableHTTPClientTransport;
}

async function connect(agentId: string): Promise<ConnectedClient> {
  const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "annotations test");
  if (!minted.ok || !minted.apiKey) throw new Error("credential setup failed");
  const transport = new StreamableHTTPClientTransport(new URL("https://worker.example/mcp"), {
    requestInit: {
      headers: { "x-amethyst-agent-id": agentId, authorization: `Bearer ${minted.apiKey}` },
    },
    fetch: async (input, init) => {
      const context = createExecutionContext();
      const response = await worker.fetch(new Request(input, init), env, context);
      await waitOnExecutionContext(context);
      return response;
    },
  });
  const client = new Client({ name: "amethyst-annotations-evaluation", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

async function disconnect({ client, transport }: ConnectedClient): Promise<void> {
  if (transport.sessionId) await transport.terminateSession();
  await client.close();
}

function payload<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  if (!("content" in result) || !Array.isArray(result.content))
    throw new Error("expected MCP content result");
  const block: unknown = result.content[0];
  if (
    typeof block !== "object" ||
    block === null ||
    !("type" in block) ||
    block.type !== "text" ||
    !("text" in block) ||
    typeof block.text !== "string"
  ) {
    throw new Error("expected MCP text result");
  }
  return JSON.parse(block.text) as T;
}

describe("MCP tool annotations and add_collaborator role", () => {
  it("advertises all four hints on every tool, with values matching each tool's behaviour", async () => {
    sequence += 1;
    const connected = await connect(`mcp-annotations-${sequence}`);
    try {
      const { tools } = await connected.client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.annotations, `${tool.name} should carry annotations`).toBeDefined();
        for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
          expect(typeof tool.annotations?.[hint], `${tool.name}.${hint}`).toBe("boolean");
        }
        // Every tool operates on local Durable Object state only.
        expect(tool.annotations?.openWorldHint, `${tool.name}.openWorldHint`).toBe(false);
      }
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      expect(byName.get("read_section")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
      expect(byName.get("list_documents")?.annotations).toMatchObject({
        readOnlyHint: true,
        idempotentHint: true,
      });
      expect(byName.get("subscribe")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
      expect(byName.get("delete_section")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
      expect(byName.get("update_section")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
      expect(byName.get("create_section")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      });
      expect(byName.get("remove_collaborator")?.annotations).toMatchObject({
        destructiveHint: true,
        idempotentHint: true,
      });
      expect(byName.get("add_collaborator")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      });

      const addCollaborator = byName.get("add_collaborator");
      expect(addCollaborator?.inputSchema.properties).toHaveProperty("role");
      expect(addCollaborator?.inputSchema.required ?? []).not.toContain("role");
      expect(addCollaborator?.inputSchema.properties?.role).toMatchObject({
        type: "string",
        enum: ["editor", "viewer"],
      });
    } finally {
      await disconnect(connected);
    }
  });

  it("honours role=viewer (read-only) and the editor default on add_collaborator", async () => {
    sequence += 1;
    const ownerId = `mcp-role-owner-${sequence}`;
    const viewerId = `mcp-role-viewer-${sequence}`;
    const editorId = `mcp-role-editor-${sequence}`;
    const owner = await connect(ownerId);
    const viewer = await connect(viewerId);
    const editor = await connect(editorId);
    try {
      const document = payload<{ docId: string }>(
        await owner.client.callTool({
          name: "create_document",
          arguments: { title: "Role plan", operationId: `mcp-role-create-${sequence}` },
        }),
      );
      const docId = String(document.docId);
      const section = payload<{ sectionId: string }>(
        await owner.client.callTool({
          name: "create_section",
          arguments: { docId, title: "Architecture" },
        }),
      );
      const sectionId = String(section.sectionId);

      await owner.client.callTool({
        name: "add_collaborator",
        arguments: { docId, agentId: viewerId, role: "viewer" },
      });
      // A viewer can read but cannot edit.
      const viewerRead = await viewer.client.callTool({
        name: "read_section",
        arguments: { docId, sectionId },
      });
      expect(viewerRead.isError).toBeFalsy();
      const viewerBase = payload<{ baseVersion: string }>(viewerRead);
      const viewerUpdate = await viewer.client.callTool({
        name: "update_section",
        arguments: { docId, sectionId, markdown: "Viewer edit.", baseVersion: viewerBase.baseVersion },
      });
      expect(viewerUpdate.isError).toBe(true);

      // Omitting role defaults to editor, which may edit.
      await owner.client.callTool({
        name: "add_collaborator",
        arguments: { docId, agentId: editorId },
      });
      const editorRead = payload<{ baseVersion: string }>(
        await editor.client.callTool({
          name: "read_section",
          arguments: { docId, sectionId },
        }),
      );
      const editorUpdate = payload<{ status: string }>(
        await editor.client.callTool({
          name: "update_section",
          arguments: {
            docId,
            sectionId,
            markdown: "Editor edit.",
            baseVersion: editorRead.baseVersion,
          },
        }),
      );
      expect(editorUpdate.status).toBe("applied");
    } finally {
      await Promise.all([disconnect(owner), disconnect(viewer), disconnect(editor)]);
    }
  });
});
