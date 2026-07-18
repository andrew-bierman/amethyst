import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

let counter = 0;

/** A fresh registry-DO name per test, so tests never share persisted DO storage. */
function freshRegistry() {
  counter += 1;
  return env.REGISTRY_DO.getByName(`test-registry-${counter}`);
}

describe("RegistryDurableObject (U7 gap-resolution)", () => {
  describe("document registry", () => {
    it("hasDocument is false for a docId that was never registered", async () => {
      const registry = freshRegistry();
      expect(await registry.hasDocument("does-not-exist")).toBe(false);
    });

    it("registerDocument makes hasDocument true and records the creator as a collaborator", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "My Document", "agent-a");

      expect(await registry.hasDocument("doc-1")).toBe(true);
      const docs = await registry.listDocuments("agent-a");
      expect(docs).toEqual([{ docId: "doc-1", title: "My Document" }]);
    });

    it("listDocuments returns only documents the given agent collaborates on", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "Doc One", "agent-a");
      await registry.registerDocument("doc-2", "Doc Two", "agent-b");

      expect(await registry.listDocuments("agent-a")).toEqual([{ docId: "doc-1", title: "Doc One" }]);
      expect(await registry.listDocuments("agent-b")).toEqual([{ docId: "doc-2", title: "Doc Two" }]);
      expect(await registry.listDocuments("agent-c")).toEqual([]);
    });

    it("addCollaborator makes the new collaborator's listDocuments include the document", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "Shared Doc", "agent-a");

      expect(await registry.listDocuments("agent-b")).toEqual([]);
      await registry.addCollaborator("doc-1", "agent-b");
      expect(await registry.listDocuments("agent-b")).toEqual([{ docId: "doc-1", title: "Shared Doc" }]);

      // The original collaborator is unaffected.
      expect(await registry.listDocuments("agent-a")).toEqual([{ docId: "doc-1", title: "Shared Doc" }]);
    });

    it("addCollaborator is idempotent -- calling it twice does not duplicate the entry", async () => {
      const registry = freshRegistry();
      await registry.registerDocument("doc-1", "Doc", "agent-a");

      await registry.addCollaborator("doc-1", "agent-b");
      await registry.addCollaborator("doc-1", "agent-b");

      expect(await registry.listDocuments("agent-b")).toEqual([{ docId: "doc-1", title: "Doc" }]);
    });
  });

  describe("API-key credentials (KTD9)", () => {
    it("mintApiKey returns a raw key that validateApiKey then accepts", async () => {
      const registry = freshRegistry();
      const rawKey = await registry.mintApiKey("agent-a");

      expect(typeof rawKey).toBe("string");
      expect(rawKey.length).toBeGreaterThan(20);
      expect(await registry.validateApiKey("agent-a", rawKey)).toBe(true);
    });

    it("validateApiKey rejects a wrong key for a known agent", async () => {
      const registry = freshRegistry();
      await registry.mintApiKey("agent-a");

      expect(await registry.validateApiKey("agent-a", "totally-wrong-key")).toBe(false);
    });

    it("validateApiKey rejects any key for an agent that never had one minted, without throwing", async () => {
      const registry = freshRegistry();
      await expect(registry.validateApiKey("never-minted", "anything")).resolves.toBe(false);
    });

    it("re-minting a key for the same agent revokes the old key", async () => {
      const registry = freshRegistry();
      const firstKey = await registry.mintApiKey("agent-a");
      expect(await registry.validateApiKey("agent-a", firstKey)).toBe(true);

      const secondKey = await registry.mintApiKey("agent-a");
      expect(secondKey).not.toBe(firstKey);
      expect(await registry.validateApiKey("agent-a", firstKey)).toBe(false);
      expect(await registry.validateApiKey("agent-a", secondKey)).toBe(true);
    });

    it("two agents' keys are independent -- one agent's key never validates for another agent", async () => {
      const registry = freshRegistry();
      const keyA = await registry.mintApiKey("agent-a");
      await registry.mintApiKey("agent-b");

      expect(await registry.validateApiKey("agent-b", keyA)).toBe(false);
    });
  });
});
