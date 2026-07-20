import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AmethystApiError, AmethystClient, exchangeBrowserInvite } from "../../packages/sdk/src/index.ts";
import worker from "../../src/index.ts";

let sequence = 0;
async function client(label: string) {
  sequence += 1;
  const agentId = `sdk-${label}-${sequence}`;
  const credential = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "SDK test");
  if (!credential.ok || !credential.apiKey) throw new Error("credential setup failed");
  const workerFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const context = createExecutionContext();
    const response = await worker.fetch(request, env, context);
    await waitOnExecutionContext(context);
    return response;
  };
  return new AmethystClient({
    origin: "https://worker.example",
    agentId,
    apiKey: credential.apiKey,
    fetch: workerFetch,
  });
}

describe("generated Amethyst SDK", () => {
  it("completes a REST-only typed golden path", async () => {
    const sdk = await client("owner");
    const document = await sdk.createDocument({ title: "SDK plan", operationId: `sdk-create-${sequence}` });
    const browserInvite = await sdk.createBrowserInvite(document.docId, {
      principalId: `browser-sdk-${sequence}`,
      role: "viewer",
      expiresInSeconds: 300,
    });
    expect(browserInvite.inviteToken).toContain(".");
    const section = await sdk.createSection(document.docId, { title: "Architecture" });
    const baseline = await sdk.readSection(document.docId, section.sectionId);
    const update = await sdk.updateSection(document.docId, section.sectionId, {
      markdown: "Use the public contract.",
      baseVersion: baseline.baseVersion,
    });
    expect(update.status).toBe("applied");
    await sdk.claimSection(document.docId, section.sectionId);
    expect(await sdk.readClaims(document.docId)).toHaveLength(1);
    const projection = await sdk.getMarkdownProjection(document.docId);
    expect(projection.markdown).toContain("Use the public contract.");
  });

  it("throws a strict typed error for contract errors", async () => {
    const sdk = await client("error");
    const error = await sdk.getDocumentMetadata("unknown").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AmethystApiError);
    expect(error).toMatchObject({ status: 404, code: "resource_not_found", retryable: false });
  });

  it("preserves retryable emergency shutdown errors", async () => {
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "service_unavailable",
              message: "Document writes are temporarily disabled.",
              retryable: true,
            },
          },
          { status: 503 },
        ),
    });
    expect(
      await sdk.createDocument({ title: "Blocked", operationId: "blocked" }).catch((cause) => cause),
    ).toBeInstanceOf(AmethystApiError);
    expect(await sdk.listDocuments().catch((cause) => cause)).toMatchObject({
      status: 503,
      code: "service_unavailable",
      retryable: true,
    });
  });

  it("sends the tenant authority for organization-owned agent credentials", async () => {
    let request: Request | undefined;
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "planning-agent",
      apiKey: "tenant-key",
      tenantId: "engineering-org",
      fetch: async (input, init) => {
        request = new Request(input, init);
        return Response.json({ data: [] });
      },
    });

    await sdk.listDocuments();
    expect(request?.headers.get("x-amethyst-agent-id")).toBe("planning-agent");
    expect(request?.headers.get("x-amethyst-tenant-id")).toBe("engineering-org");
  });

  it("uses a Better Auth cookie for tenant credential administration", async () => {
    let request: Request | undefined;
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      humanSession: { cookie: "__Secure-better-auth.session_token=signed" },
      fetch: async (input, init) => {
        request = new Request(input, init);
        return Response.json({
          data: {
            tenantId: "engineering-org",
            agentId: "planning-agent",
            credentialId: "credential-id",
            apiKey: "returned-once",
          },
        });
      },
    });

    await sdk.mintTenantAgentCredential("planning-agent", { reason: "onboard repository agent" });
    expect(request?.headers.get("cookie")).toContain("better-auth.session_token");
    expect(request?.headers.get("origin")).toBe("https://worker.example");
    expect(request?.headers.get("authorization")).toBeNull();
  });

  it("normalizes network and invalid JSON failures to typed SDK errors", async () => {
    const network = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () => {
        throw new TypeError("offline");
      },
    });
    expect(await network.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 0,
      retryable: true,
    });
    const invalidJson = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () => new Response("not-json", { status: 502 }),
    });
    expect(await invalidJson.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 502,
      retryable: false,
    });
    expect(
      () =>
        new AmethystClient({
          origin: "https://worker.example/api/v1",
          agentId: "agent",
          apiKey: "key",
        }),
    ).toThrow("must not include a path");
    expect(
      () => new AmethystClient({ origin: "http://amethyst.example", agentId: "agent", apiKey: "key" }),
    ).toThrow("requires HTTPS");
  });

  it("keeps the timeout active while reading a never-ending response body", async () => {
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      timeoutMs: 10,
      fetch: async (_input, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    expect(await sdk.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 0,
      retryable: true,
      message: "The Amethyst API request timed out.",
    });
  });

  it("rejects operation-specific malformed success data", async () => {
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      agentId: "agent",
      apiKey: "key",
      fetch: async () => Response.json({ data: [{ docId: 42, title: "wrong" }] }),
    });
    expect(await sdk.listDocuments().catch((cause: unknown) => cause)).toMatchObject({
      code: "invalid_response",
      status: 200,
    });
  });

  it("supports the server-only browser session transport without an API key", async () => {
    const requests: Request[] = [];
    const browserFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.endsWith("/browser/invites/exchange")) {
        return Response.json(
          {
            data: {
              csrfToken: "csrf",
              expiresAt: 42,
              docId: "doc",
              role: "editor",
              principalId: "browser:id",
            },
          },
          { status: 201, headers: { "set-cookie": "__Host-amethyst_session=secret; HttpOnly" } },
        );
      }
      return Response.json({ data: [] });
    };
    const exchanged = await exchangeBrowserInvite({
      origin: "https://worker.example",
      inviteToken: "invite.secret",
      fetch: browserFetch,
    });
    expect(exchanged.sessionCookie).toBe("__Host-amethyst_session=secret");
    const sdk = new AmethystClient({
      origin: "https://worker.example",
      browserSession: { cookie: exchanged.sessionCookie, csrfToken: exchanged.csrfToken },
      fetch: browserFetch,
    });
    await sdk.listDocuments();
    expect(requests.at(-1)?.headers.get("cookie")).toBe(exchanged.sessionCookie);
    expect(requests.at(-1)?.headers.get("authorization")).toBeNull();
  });

  it("rejects insecure invite origins and times out while parsing the response body", async () => {
    await expect(
      exchangeBrowserInvite({ origin: "http://worker.example", inviteToken: "invite" }),
    ).rejects.toThrow("requires HTTPS");
    const error = await exchangeBrowserInvite({
      origin: "https://worker.example",
      inviteToken: "invite",
      timeoutMs: 5,
      fetch: async (_input, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            },
          }),
        ),
    }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 0, retryable: true, message: "The invite exchange timed out." });
  });
});
