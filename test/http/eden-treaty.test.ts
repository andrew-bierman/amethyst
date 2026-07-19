import { env } from "cloudflare:workers";
import { treaty } from "@elysia/eden";
import { describe, expect, it } from "vitest";
import { createAmethystTreaty } from "../../src/http/client.ts";
import { createElysiaApi } from "../../src/http/elysia.ts";

let sequence = 0;

describe("Eden Treaty", () => {
  it("infers the REST tree and executes a typed document creation through workerd", async () => {
    sequence += 1;
    const agentId = `eden-owner-${sequence}`;
    const minted = await env.REGISTRY_DO.getByName("global").mintApiKey(agentId, "test", "Eden test");
    if (!minted.ok || !minted.apiKey) throw new Error("mint failed");

    const app = createElysiaApi(env);
    const api = treaty(app, {
      headers: {
        authorization: `Bearer ${minted.apiKey}`,
        "x-amethyst-agent-id": agentId,
      },
      fetcher: (request, init) => app.handle(new Request(request, init)),
    });

    const result = await api.api.v1.documents.post({
      title: "Typed beta plan",
      operationId: `eden-create-${sequence}`,
    });

    expect(result.error).toBeNull();
    expect(result.response.status).toBe(201);
    if (result.data && "data" in result.data) {
      const typedResult: { title: string; docId: string } = result.data.data;
      void typedResult;
    }
    expect(result.data).toMatchObject({ data: { title: "Typed beta plan" } });

    const verifyCreateTypes = (client: typeof api) => {
      // @ts-expect-error Eden must reject a create payload without operationId.
      void client.api.v1.documents.post({ title: "Incomplete" });
    };
    void verifyCreateTypes;
  });

  it("fails closed on insecure hosted Treaty origins", () => {
    expect(() => createAmethystTreaty("http://example.com")).toThrow(/HTTPS/);
    expect(() => createAmethystTreaty("http://localhost:8787")).not.toThrow();
  });
});
