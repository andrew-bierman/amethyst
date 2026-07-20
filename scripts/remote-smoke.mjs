import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const requiredTools = [
  "create_document",
  "list_documents",
  "create_section",
  "read_section",
  "update_section",
  "get_diff_since",
];

function mcpPayload(result) {
  const block = result.content?.[0];
  if (block?.type !== "text" || typeof block.text !== "string") {
    throw new Error("MCP tool returned an invalid content envelope");
  }
  return JSON.parse(block.text);
}

function requireHttpsOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("AMETHYST_SMOKE_URL must be an HTTPS origin without a path");
  }
  return url.origin;
}

async function responseJson(response, label, expectedStatus) {
  const body = await response.json().catch(() => undefined);
  if (response.status !== expectedStatus) {
    const code = body?.error?.code ?? "unexpected_response";
    throw new Error(`${label} failed with HTTP ${response.status} (${code})`);
  }
  if (!/^[0-9a-f-]{36}$/.test(response.headers.get("x-amethyst-request-id") ?? "")) {
    throw new Error(`${label} omitted the server-generated request ID`);
  }
  return body;
}

export async function runRemoteSmoke({
  origin,
  webOrigin,
  adminSecret,
  fetchImpl = fetch,
  now = Date.now,
  expectedEnvironment = "staging",
  requestTimeoutMs = 15_000,
}) {
  const startedAt = now();
  const suffix = `${startedAt}-${crypto.randomUUID().slice(0, 8)}`;
  const agentId = `staging-smoke-${suffix}`;
  const operatorHeaders = {
    "content-type": "application/json",
    "x-amethyst-admin-secret": adminSecret,
    "x-amethyst-operator-id": "staging-smoke",
  };
  let apiKey;
  let credentialMayExist = false;
  let client;
  let transport;
  let docId;
  let sectionId;
  const markdown = "Use Durable Objects.\n\nEstimate: three days.";
  const checks = [];
  const request = (input, init = {}) => {
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetchImpl(input, { ...init, signal });
  };

  const check = async (name, operation) => {
    const checkStartedAt = now();
    await operation();
    checks.push({ name, durationMs: now() - checkStartedAt, status: "passed" });
  };

  const api = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${apiKey}`);
    headers.set("x-amethyst-agent-id", agentId);
    if (init.body) headers.set("content-type", "application/json");
    return request(`${origin}/api/v1${path}`, { ...init, headers });
  };

  try {
    await check("health", async () => {
      const body = await responseJson(await request(`${origin}/`), "health", 200);
      if (body.status !== "ok" || body.environment !== expectedEnvironment) {
        throw new Error(`health did not identify a healthy ${expectedEnvironment} environment`);
      }
    });

    await check("web_worker", async () => {
      const response = await request(`${webOrigin}/`);
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) {
        throw new Error(`web Worker failed with HTTP ${response.status}`);
      }
      const policy = response.headers.get("content-security-policy") ?? "";
      if (!policy.includes("object-src 'none'") || !policy.includes("frame-ancestors 'none'")) {
        throw new Error("web Worker omitted the required content security policy");
      }
      if (!(await response.text()).includes("Amethyst private beta")) {
        throw new Error("web Worker did not render the beta entry point");
      }
    });

    await check("credential_mint", async () => {
      credentialMayExist = true;
      const response = await request(`${origin}/admin/agents/${agentId}/api-key`, {
        method: "POST",
        headers: operatorHeaders,
        body: JSON.stringify({ reason: "automated staging release smoke" }),
      });
      const body = await responseJson(response, "credential mint", 201);
      if (typeof body.apiKey !== "string" || body.apiKey.length < 32) {
        throw new Error("credential mint did not return a usable one-time key");
      }
      apiKey = body.apiKey;
    });

    await check("mcp_discovery", async () => {
      transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: {
          headers: { authorization: `Bearer ${apiKey}`, "x-amethyst-agent-id": agentId },
        },
        fetch: request,
      });
      client = new Client({ name: "amethyst-staging-smoke", version: "1.0.0" });
      await client.connect(transport);
      const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
      const missing = requiredTools.filter((name) => !names.has(name));
      if (missing.length > 0) throw new Error(`MCP discovery is missing tools: ${missing.join(", ")}`);
      docId = mcpPayload(
        await client.callTool({
          name: "create_document",
          arguments: { title: `Staging smoke ${suffix}`, operationId: `smoke-${suffix}` },
        }),
      ).docId;
      sectionId = mcpPayload(
        await client.callTool({ name: "create_section", arguments: { docId, title: "Architecture" } }),
      ).sectionId;
      const baseline = mcpPayload(
        await client.callTool({ name: "read_section", arguments: { docId, sectionId } }),
      );
      const updated = mcpPayload(
        await client.callTool({
          name: "update_section",
          arguments: { docId, sectionId, markdown, baseVersion: baseline.baseVersion },
        }),
      );
      if (updated.status !== "applied") throw new Error("MCP update did not apply");
    });

    await check("document_lifecycle", async () => {
      const section = await responseJson(
        await api(`/documents/${docId}/sections/${sectionId}`),
        "REST read of MCP section",
        200,
      );
      if (section.data?.markdown !== markdown) throw new Error("REST did not observe the MCP update");
      const projection = await responseJson(
        await api(`/documents/${docId}/markdown`),
        "Markdown projection",
        200,
      );
      if (projection.data?.markdown !== `## Architecture\n\n${markdown}`) {
        throw new Error("complete Markdown projection did not preserve the expected content");
      }
    });

    await check("browser_participation", async () => {
      const invite = await responseJson(
        await api(`/documents/${docId}/browser-invites`, {
          method: "POST",
          body: JSON.stringify({ principalId: "staging-smoke-browser", role: "viewer", expiresInSeconds: 300 }),
        }),
        "browser invite",
        201,
      );
      const exchangeResponse = await request(`${origin}/api/v1/browser/invites/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ inviteToken: invite.data?.inviteToken }),
      });
      const exchange = await responseJson(exchangeResponse, "browser invite exchange", 201);
      const cookie = exchangeResponse.headers.get("set-cookie")?.split(";", 1)[0];
      if (!cookie) throw new Error("browser exchange omitted the secure session cookie");
      await responseJson(
        await request(`${origin}/api/v1/documents/${docId}/markdown`, { headers: { cookie } }),
        "browser Markdown read",
        200,
      );
      await responseJson(
        await request(`${origin}/api/v1/browser/session/logout`, {
          method: "POST",
          headers: { cookie, origin, "x-amethyst-csrf": exchange.data?.csrfToken },
        }),
        "browser logout",
        200,
      );
      const loggedOut = await request(`${origin}/api/v1/documents/${docId}/markdown`, {
        headers: { cookie },
      });
      if (loggedOut.status !== 401) throw new Error("logged-out browser session remained usable");
    });
  } finally {
    if (transport?.sessionId) await transport.terminateSession().catch(() => undefined);
    await client?.close().catch(() => undefined);
    if (credentialMayExist) {
      const revoked = await request(`${origin}/admin/agents/${agentId}/api-key`, {
        method: "DELETE",
        headers: operatorHeaders,
        body: JSON.stringify({ reason: "automated staging release smoke cleanup" }),
      });
      if (revoked.status !== 200 && revoked.status !== 404) {
        await responseJson(revoked, "credential revoke", 200);
      }
      if (apiKey) {
        const rejected = await api("/documents");
        if (rejected.status !== 401) throw new Error("revoked smoke credential remained usable");
      }
      checks.push({ name: "credential_revocation", durationMs: 0, status: "passed" });
    }
  }

  return { status: "passed", origin, durationMs: now() - startedAt, checks };
}

async function main() {
  const origin = requireHttpsOrigin(process.env.AMETHYST_SMOKE_URL ?? "");
  const webOrigin = requireHttpsOrigin(process.env.AMETHYST_WEB_URL ?? "");
  const adminSecret = process.env.ADMIN_SECRET?.trim();
  if (!adminSecret) throw new Error("ADMIN_SECRET is required");
  const result = await runRemoteSmoke({ origin, webOrigin, adminSecret });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (import.meta.main) await main();
