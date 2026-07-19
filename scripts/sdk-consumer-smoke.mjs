import packageJson from "../packages/sdk/package.json" with { type: "json" };

const entry = packageJson.exports["."];
if (typeof entry !== "string" || !entry.startsWith("./dist/")) {
  throw new Error("@amethyst/sdk must declare a built dist export.");
}
const { AmethystApiError, AmethystClient } = await import(new URL(`../packages/sdk/${entry.slice(2)}`, import.meta.url).href);

if (typeof AmethystClient !== "function" || typeof AmethystApiError !== "function") {
  throw new Error("@amethyst/sdk declared package export is not consumable.");
}
const client = new AmethystClient({
  origin: "http://127.0.0.1:8787",
  agentId: "consumer-smoke",
  apiKey: "not-used",
});
if (!(client instanceof AmethystClient)) throw new Error("SDK consumer construction failed.");
