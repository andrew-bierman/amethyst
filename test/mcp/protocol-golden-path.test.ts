import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.ts";

let sequence = 0;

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

describe("local black-box MCP protocol integration", () => {
  it("discovers and uses the authenticated published agent surface", async () => {
    sequence += 1;
    const agentId = `mcp-protocol-${sequence}`;
    const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "protocol test");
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
    const client = new Client({ name: "amethyst-black-box-evaluation", version: "1.0.0" });
    await client.connect(transport);
    try {
      const discovered = await client.listTools();
      const names = discovered.tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "create_document",
          "list_documents",
          "list_sections",
          "read_section",
          "update_section",
          "claim_section",
          "read_claims",
          "get_awareness_state",
          "get_diff_since",
        ]),
      );
      // Lifecycle/approved projection is intentionally not advertised yet.
      expect(names).not.toContain("mark_ready");
      expect(names).not.toContain("get_approved_markdown");

      const document = payload<{ docId: string }>(
        await client.callTool({
          name: "create_document",
          arguments: { title: "MCP plan", operationId: `mcp-create-${sequence}` },
        }),
      );
      const docId = String(document.docId);
      const section = payload<{ sectionId: string }>(
        await client.callTool({ name: "create_section", arguments: { docId, title: "Architecture" } }),
      );
      const sectionId = String(section.sectionId);
      const baseline = payload<{ markdown: string; baseVersion: string }>(
        await client.callTool({ name: "read_section", arguments: { docId, sectionId } }),
      );
      expect(baseline.markdown).toBe("");
      const baseVersion = baseline.baseVersion;
      const first = payload<{ status: string; baseVersion: string }>(
        await client.callTool({
          name: "update_section",
          arguments: { docId, sectionId, markdown: "Estimate: three days.", baseVersion },
        }),
      );
      expect(first.status).toBe("applied");
      const conflict = payload<{ status: string; code: string; recovery: string }>(
        await client.callTool({
          name: "update_section",
          arguments: { docId, sectionId, markdown: "Estimate: eight days.", baseVersion },
        }),
      );
      expect(conflict).toMatchObject({
        status: "conflict",
        code: "overlapping_changes",
        recovery: "re_read_and_retry",
      });
      const diff = payload<{ diff: string }>(
        await client.callTool({ name: "get_diff_since", arguments: { docId, sectionId, baseVersion } }),
      );
      expect(diff.diff).toContain("Estimate: three days.");
      await client.callTool({ name: "claim_section", arguments: { docId, sectionId } });
      const claims = payload<Array<{ sectionId: string; agentId: string }>>(
        await client.callTool({ name: "read_claims", arguments: { docId } }),
      );
      expect(claims).toEqual([expect.objectContaining({ sectionId, agentId })]);
      await client.callTool({ name: "heartbeat", arguments: { docId } });
      const awareness = payload<Array<{ agentId: string; status: string }>>(
        await client.callTool({ name: "get_awareness_state", arguments: { docId } }),
      );
      expect(awareness).toContainEqual(expect.objectContaining({ agentId, status: "connected" }));
      expect(
        payload<Array<{ docId: string }>>(await client.callTool({ name: "list_documents", arguments: {} })),
      ).toEqual([expect.objectContaining({ docId })]);
      expect(
        payload<Array<{ sectionId: string }>>(
          await client.callTool({ name: "list_sections", arguments: { docId } }),
        ),
      ).toEqual([expect.objectContaining({ sectionId })]);
      const rejected = await client.callTool({
        name: "get_document_metadata",
        arguments: { docId: "unknown-document" },
      });
      expect(rejected.isError).toBe(true);
      expect(payload<{ code: string; retryable: boolean }>(rejected)).toMatchObject({
        code: "resource_not_found",
        retryable: false,
      });
    } finally {
      if (transport.sessionId) await transport.terminateSession();
      await client.close();
    }
  });
});
