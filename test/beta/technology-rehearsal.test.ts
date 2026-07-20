import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.ts";

function toolPayload<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  if (!("content" in result) || !Array.isArray(result.content)) throw new Error("missing MCP content");
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("missing MCP text result");
  return JSON.parse(block.text) as T;
}

async function localFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const context = createExecutionContext();
  const response = await worker.fetch(new Request(input, init), env, context);
  await waitOnExecutionContext(context);
  return response;
}

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

describe("curated beta technology rehearsal", () => {
  it("converges MCP and web contributions, records activation, and recovers a stale edit", async () => {
    const suffix = crypto.randomUUID();
    const ownerId = `rehearsal-owner-${suffix}`;
    const exerciseId = `rehearsal-${suffix}`;
    const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(
      ownerId,
      "rehearsal-operator",
      "curated technology rehearsal",
    );
    if (!minted.ok || !minted.apiKey) throw new Error("credential setup failed");
    const ownerHeaders = {
      authorization: `Bearer ${minted.apiKey}`,
      "x-amethyst-agent-id": ownerId,
    };
    let transport: StreamableHTTPClientTransport | undefined;
    let client: Client | undefined;
    let browserCookie = "";
    let csrfToken = "";
    let docId = "";
    let credentialRevoked = false;
    try {
      transport = new StreamableHTTPClientTransport(new URL("https://worker.example/mcp"), {
        requestInit: { headers: ownerHeaders },
        fetch: localFetch,
      });
      client = new Client({ name: "amethyst-beta-rehearsal", version: "1.0.0" });
      await client.connect(transport);
      docId = toolPayload<{ docId: string }>(
        await client.callTool({
          name: "create_document",
          arguments: { title: "Notification delivery architecture", operationId: exerciseId },
        }),
      ).docId;
      const requirementsId = toolPayload<{ sectionId: string }>(
        await client.callTool({
          name: "create_section",
          arguments: { docId, title: "Product requirements and non-goals" },
        }),
      ).sectionId;
      const architectureId = toolPayload<{ sectionId: string }>(
        await client.callTool({
          name: "create_section",
          arguments: { docId, title: "Architecture and level of effort" },
        }),
      ).sectionId;

      await json(
        await localFetch("https://worker.example/admin/beta/exercises", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-amethyst-admin-secret": env.ADMIN_SECRET,
            "x-amethyst-operator-id": "rehearsal-facilitator",
          },
          body: JSON.stringify({
            exerciseId,
            tenantId: "legacy",
            documentId: docId,
            leadId: "lead-a",
            startedAt: new Date().toISOString(),
          }),
        }),
        201,
      );

      const architectureBaseline = toolPayload<{ baseVersion: string }>(
        await client.callTool({ name: "read_section", arguments: { docId, sectionId: architectureId } }),
      );
      expect(
        toolPayload<{ status: string }>(
          await client.callTool({
            name: "update_section",
            arguments: {
              docId,
              sectionId: architectureId,
              markdown:
                "## Recommendation\n\nUse a durable outbox so delivery failure cannot roll back the ready revision.\n\n## LOE\n\nFive engineering days including retry and rollout tests.",
              baseVersion: architectureBaseline.baseVersion,
            },
          }),
        ).status,
      ).toBe("applied");

      const invite = await json<{ data: { inviteToken: string } }>(
        await localFetch(`https://worker.example/api/v1/documents/${docId}/browser-invites`, {
          method: "POST",
          headers: { ...ownerHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            principalId: `product-contributor-${suffix}`,
            role: "editor",
            expiresInSeconds: 300,
          }),
        }),
        201,
      );
      const exchangeResponse = await localFetch("https://worker.example/api/v1/browser/invites/exchange", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://worker.example" },
        body: JSON.stringify({ inviteToken: invite.data.inviteToken }),
      });
      const exchange = await json<{ data: { csrfToken: string } }>(exchangeResponse, 201);
      browserCookie = exchangeResponse.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
      csrfToken = exchange.data.csrfToken;
      expect(browserCookie).not.toBe("");

      const browserHeaders = {
        cookie: browserCookie,
        origin: "https://worker.example",
        "x-amethyst-csrf": csrfToken,
      };
      const requirements = await json<{ data: { baseVersion: string } }>(
        await localFetch(`https://worker.example/api/v1/documents/${docId}/sections/${requirementsId}`, {
          headers: { cookie: browserCookie },
        }),
      );
      const requirementsMarkdown =
        "## Requirements\n\nNotify by email after a revision is ready.\n\n## Non-goals\n\nWebhook delivery and embedding document content are deferred.";
      const browserUpdate = await json<{ data: { status: string } }>(
        await localFetch(`https://worker.example/api/v1/documents/${docId}/sections/${requirementsId}`, {
          method: "PUT",
          headers: { ...browserHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            markdown: requirementsMarkdown,
            baseVersion: requirements.data.baseVersion,
          }),
        }),
      );
      expect(browserUpdate.data.status).toBe("applied");

      const evidence = await json<{
        exercise: {
          exerciseId: string;
          documentId: string;
          events: Array<{
            event: string;
            participantId: string;
            surface: string;
            sectionId: string;
            documentRevision: number;
          }>;
          technicalActivationCandidate: boolean;
        };
      }>(
        await localFetch(`https://worker.example/admin/beta/exercises/${exerciseId}`, {
          headers: {
            "x-amethyst-admin-secret": env.ADMIN_SECRET,
            "x-amethyst-operator-id": "rehearsal-facilitator",
          },
        }),
      );
      expect(new Set(evidence.exercise.events.map((event) => event.surface))).toEqual(
        new Set(["mcp", "web"]),
      );
      expect(evidence.exercise.events).toHaveLength(2);
      expect(evidence.exercise).toMatchObject({ exerciseId, documentId: docId });
      expect(new Set(evidence.exercise.events.map((event) => event.participantId)).size).toBe(2);
      expect(evidence.exercise.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "beta.contribution_persisted",
            surface: "mcp",
            sectionId: architectureId,
            participantId: expect.stringMatching(/^participant_/),
            documentRevision: expect.any(Number),
          }),
          expect.objectContaining({
            event: "beta.contribution_persisted",
            surface: "web",
            sectionId: requirementsId,
            participantId: expect.stringMatching(/^participant_/),
            documentRevision: expect.any(Number),
          }),
        ]),
      );
      expect(evidence.exercise.technicalActivationCandidate).toBe(true);
      const serializedEvidence = JSON.stringify(evidence);
      expect(serializedEvidence).not.toContain(minted.apiKey);
      expect(serializedEvidence).not.toContain(requirementsMarkdown);

      const held = toolPayload<{ markdown: string; baseVersion: string }>(
        await client.callTool({ name: "read_section", arguments: { docId, sectionId: requirementsId } }),
      );
      await json(
        await localFetch(`https://worker.example/api/v1/documents/${docId}/sections/${requirementsId}`, {
          method: "PUT",
          headers: { ...browserHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            markdown: `${held.markdown}\n\nAudit delivery attempts without storing document content.`,
            baseVersion: held.baseVersion,
          }),
        }),
      );
      const stale = toolPayload<{ status: string; recovery: string }>(
        await client.callTool({
          name: "update_section",
          arguments: {
            docId,
            sectionId: requirementsId,
            markdown: `${held.markdown}\n\nRetries must be bounded and idempotent.`,
            baseVersion: held.baseVersion,
          },
        }),
      );
      expect(stale).toMatchObject({ status: "conflict", recovery: "re_read_and_retry" });
      const current = toolPayload<{ markdown: string; baseVersion: string }>(
        await client.callTool({ name: "read_section", arguments: { docId, sectionId: requirementsId } }),
      );
      const browserAccepted = `${held.markdown}\n\nAudit delivery attempts without storing document content.`;
      expect(current.markdown).toBe(browserAccepted);
      expect(current.markdown).not.toContain("Retries must be bounded and idempotent");
      const recoveredMarkdown = `${current.markdown}\n\nRetries must be bounded and idempotent.`;
      expect(
        toolPayload<{ status: string }>(
          await client.callTool({
            name: "update_section",
            arguments: {
              docId,
              sectionId: requirementsId,
              markdown: recoveredMarkdown,
              baseVersion: current.baseVersion,
            },
          }),
        ).status,
      ).toBe("applied");

      const projection = await json<{
        data: { markdown: string; revision: string; manifest: Array<{ sectionId: string; title: string }> };
      }>(
        await localFetch(`https://worker.example/api/v1/documents/${docId}/markdown`, {
          headers: ownerHeaders,
        }),
      );
      expect(projection.data.revision).toMatch(/^rev_/);
      expect(projection.data.manifest.map(({ sectionId, title }) => ({ sectionId, title }))).toEqual([
        { sectionId: requirementsId, title: "Product requirements and non-goals" },
        { sectionId: architectureId, title: "Architecture and level of effort" },
      ]);
      expect(projection.data.markdown).toBe(
        `## Product requirements and non-goals\n\n${recoveredMarkdown}\n\n## Architecture and level of effort\n\n## Recommendation\n\nUse a durable outbox so delivery failure cannot roll back the ready revision.\n\n## LOE\n\nFive engineering days including retry and rollout tests.`,
      );

      await json(
        await localFetch("https://worker.example/api/v1/browser/session/logout", {
          method: "POST",
          headers: browserHeaders,
        }),
      );
      const revokedBrowserCookie = browserCookie;
      expect(
        (
          await localFetch(`https://worker.example/api/v1/documents/${docId}/markdown`, {
            headers: { cookie: revokedBrowserCookie },
          })
        ).status,
      ).toBe(401);
      browserCookie = "";

      const revoked = await env.REGISTRY_DO.getByName("global").revokeApiKey(
        ownerId,
        "rehearsal-operator",
        "technology rehearsal cleanup",
      );
      expect(revoked).toMatchObject({ ok: true });
      credentialRevoked = true;
      const rejectedCredential = await localFetch("https://worker.example/api/v1/documents", {
        headers: ownerHeaders,
      });
      expect(rejectedCredential.status).toBe(401);
      expect(await rejectedCredential.json()).toMatchObject({
        error: { code: "unauthorized", retryable: false },
      });
    } finally {
      if (browserCookie && csrfToken) {
        await localFetch("https://worker.example/api/v1/browser/session/logout", {
          method: "POST",
          headers: {
            cookie: browserCookie,
            origin: "https://worker.example",
            "x-amethyst-csrf": csrfToken,
          },
        }).catch(() => undefined);
      }
      if (transport?.sessionId) await transport.terminateSession().catch(() => undefined);
      await client?.close().catch(() => undefined);
      if (!credentialRevoked) {
        await env.REGISTRY_DO.getByName("global")
          .revokeApiKey(ownerId, "rehearsal-operator", "technology rehearsal cleanup")
          .catch(() => undefined);
      }
    }
  });
});
