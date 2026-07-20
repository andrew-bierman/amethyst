import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.ts";

let sequence = 0;
async function apiCredential() {
  sequence += 1;
  const agentId = `browser-owner-${sequence}`;
  const result = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "browser test");
  if (!result.ok || !result.apiKey) throw new Error("credential setup failed");
  return { agentId, apiKey: result.apiKey };
}
function request(path: string, init: RequestInit = {}) {
  return worker.fetch(
    new Request(`https://worker.example/api/v1${path}`, init),
    env,
    createExecutionContext(),
  );
}
function apiHeaders(auth: Awaited<ReturnType<typeof apiCredential>>) {
  return {
    authorization: `Bearer ${auth.apiKey}`,
    "x-amethyst-agent-id": auth.agentId,
    "content-type": "application/json",
  };
}

describe("browser invite and session boundary", () => {
  it("does not exchange a pending invite while document writes are disabled", async () => {
    const owner = await apiCredential();
    const created = await request("/documents", {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ title: "Shutdown plan", operationId: `shutdown-${sequence}` }),
    });
    const docId = ((await created.json()) as { data: { docId: string } }).data.docId;
    const invited = await request(`/documents/${docId}/browser-invites`, {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ principalId: "pending-browser", role: "viewer", expiresInSeconds: 300 }),
    });
    const inviteToken = ((await invited.json()) as { data: { inviteToken: string } }).data.inviteToken;

    const exchange = await worker.fetch(
      new Request("https://worker.example/api/v1/browser/invites/exchange", {
        method: "POST",
        headers: { origin: "https://worker.example", "content-type": "application/json" },
        body: JSON.stringify({ inviteToken }),
      }),
      { ...env, WRITE_ENABLED: "false" },
      createExecutionContext(),
    );
    expect(exchange.status).toBe(503);
    expect(await exchange.json()).toMatchObject({
      error: { code: "service_unavailable", retryable: true },
    });
    expect(await env.REGISTRY_DO.getByName("global").listDocuments("pending-browser")).toEqual([]);
  });

  it("exchanges a least-privilege invite once and uses the shared application path", async () => {
    const owner = await apiCredential();
    const created = await request("/documents", {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ title: "Browser plan", operationId: `browser-${sequence}` }),
    });
    const docId = ((await created.json()) as { data: { docId: string } }).data.docId;
    const otherCreated = await request("/documents", {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ title: "Private owner plan", operationId: `private-${sequence}` }),
    });
    const otherDocId = ((await otherCreated.json()) as { data: { docId: string } }).data.docId;
    const inviteResponse = await request(`/documents/${docId}/browser-invites`, {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({
        principalId: owner.agentId,
        role: "viewer",
        expiresInSeconds: 300,
      }),
    });
    expect(inviteResponse.status).toBe(201);
    expect(inviteResponse.headers.get("cache-control")).toBe("no-store");
    expect(inviteResponse.headers.get("pragma")).toBe("no-cache");
    const inviteToken = ((await inviteResponse.json()) as { data: { inviteToken: string } }).data.inviteToken;
    const fixedCookie = "__Host-amethyst_session=attacker.fixed";
    const exchange = await request("/browser/invites/exchange", {
      method: "POST",
      headers: { origin: "https://worker.example", "content-type": "application/json", cookie: fixedCookie },
      body: JSON.stringify({ inviteToken }),
    });
    expect(exchange.status).toBe(201);
    expect(exchange.headers.get("cache-control")).toBe("no-store");
    const setCookie = exchange.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).not.toContain("attacker.fixed");
    const browser = (await exchange.json()) as { data: { csrfToken: string } };
    const cookie = setCookie.split(";", 1)[0]!;
    const browserPrincipalId = `browser:${inviteToken.split(".", 1)[0]}`;

    // Safe browser requests may legitimately omit Origin.
    const metadata = await request(`/documents/${docId}`, { headers: { cookie } });
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ data: { title: "Browser plan" } });
    expect((await request(`/documents/${otherDocId}`, { headers: { cookie } })).status).toBe(404);
    expect(
      (
        await request(`/documents/${otherDocId}`, {
          headers: { cookie, origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("/documents", {
          method: "POST",
          headers: {
            cookie,
            origin: "https://worker.example",
            "x-amethyst-csrf": browser.data.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify({ title: "Scope escape", operationId: `escape-${sequence}` }),
        })
      ).status,
    ).toBe(404);

    const noCsrf = await request(`/documents/${docId}/browser-invites`, {
      method: "POST",
      headers: { cookie, origin: "https://worker.example" },
    });
    expect(noCsrf.status).toBe(401);
    const viewerInvite = await request(`/documents/${docId}/browser-invites`, {
      method: "POST",
      headers: {
        cookie,
        origin: "https://worker.example",
        "x-amethyst-csrf": browser.data.csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ principalId: "escalation", role: "editor", expiresInSeconds: 300 }),
    });
    expect(viewerInvite.status).toBe(404);
    const ownershipEscalation = await request(`/documents/${docId}/ownership`, {
      method: "PUT",
      headers: apiHeaders(owner),
      body: JSON.stringify({ newOwnerAgentId: browserPrincipalId }),
    });
    expect(ownershipEscalation.status).toBe(400);

    const resurrection = await request(`/documents/${docId}/collaborators`, {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ agentId: browserPrincipalId, role: "viewer" }),
    });
    expect(resurrection.status).toBe(400);

    const replay = await request("/browser/invites/exchange", {
      method: "POST",
      headers: { origin: "https://worker.example", "content-type": "application/json" },
      body: JSON.stringify({ inviteToken }),
    });
    expect(replay.status).toBe(401);

    const logout = await request("/browser/session/logout", {
      method: "POST",
      headers: { cookie, origin: "https://worker.example", "x-amethyst-csrf": browser.data.csrfToken },
    });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("cache-control")).toBe("no-store");
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(
      (await request(`/documents/${docId}`, { headers: { cookie, origin: "https://worker.example" } }))
        .status,
    ).toBe(401);

    const removalInviteResponse = await request(`/documents/${docId}/browser-invites`, {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ principalId: "removal", role: "viewer", expiresInSeconds: 300 }),
    });
    const removalToken = ((await removalInviteResponse.json()) as { data: { inviteToken: string } }).data
      .inviteToken;
    const removalExchange = await request("/browser/invites/exchange", {
      method: "POST",
      headers: { origin: "https://worker.example", "content-type": "application/json" },
      body: JSON.stringify({ inviteToken: removalToken }),
    });
    const removalCookie = removalExchange.headers.get("set-cookie")!.split(";", 1)[0]!;
    const removalPrincipal = `browser:${removalToken.split(".", 1)[0]}`;
    expect(
      (
        await request(`/documents/${docId}/collaborators/${encodeURIComponent(removalPrincipal)}`, {
          method: "DELETE",
          headers: apiHeaders(owner),
        })
      ).status,
    ).toBe(200);
    expect((await request(`/documents/${docId}`, { headers: { cookie: removalCookie } })).status).toBe(401);
    expect(
      (
        await request(`/documents/${docId}/collaborators`, {
          method: "POST",
          headers: apiHeaders(owner),
          body: JSON.stringify({ agentId: removalPrincipal, role: "viewer" }),
        })
      ).status,
    ).toBe(400);
    const audit = await env.REGISTRY_DO.getByName("global").listBrowserAudit(0, 20);
    const serializedAudit = JSON.stringify(audit);
    expect(serializedAudit).not.toContain(inviteToken);
    expect(serializedAudit).not.toContain(cookie);
    expect(serializedAudit).not.toContain(browser.data.csrfToken);
    expect(audit.events.map((event) => event.action)).toEqual(
      expect.arrayContaining(["invite_created", "invite_exchanged", "invite_rejected", "session_revoked"]),
    );
  });

  it("rejects cross-origin exchange, owner role, expired invites, and environment reuse", async () => {
    const owner = await apiCredential();
    const created = await request("/documents", {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ title: "Bounds", operationId: `bounds-${sequence}` }),
    });
    const docId = ((await created.json()) as { data: { docId: string } }).data.docId;
    const ownerInvite = await request(`/documents/${docId}/browser-invites`, {
      method: "POST",
      headers: apiHeaders(owner),
      body: JSON.stringify({ principalId: "not-owner", role: "owner", expiresInSeconds: 300 }),
    });
    expect(ownerInvite.status).toBe(400);
    const registry = env.REGISTRY_DO.getByName("global");
    const expired = await registry.createBrowserInvite(
      docId,
      "expired-user",
      "viewer",
      Date.now() - 1,
      owner.agentId,
      "local",
    );
    if (!expired.ok) throw new Error("invite setup failed");
    expect((await registry.exchangeBrowserInvite(expired.inviteToken, "local", Date.now() + 1000)).ok).toBe(
      false,
    );
    expect(await registry.listDocuments("expired-user")).toEqual([]);
    const isolated = await registry.createBrowserInvite(
      docId,
      "isolated-user",
      "viewer",
      Date.now() + 10000,
      owner.agentId,
      "staging",
    );
    if (!isolated.ok) throw new Error("invite setup failed");
    expect((await registry.exchangeBrowserInvite(isolated.inviteToken, "local", Date.now() + 1000)).ok).toBe(
      false,
    );
    const crossOrigin = await request("/browser/invites/exchange", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ inviteToken: "x".repeat(50) }),
    });
    expect(crossOrigin.status).toBe(403);
  });
});
