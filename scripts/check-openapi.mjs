import { readFile } from "node:fs/promises";
import { serializeOpenApi } from "../src/contracts/openapi.ts";

const expected = await readFile(new URL("../openapi.v1.json", import.meta.url), "utf8");
const actual = serializeOpenApi();
if (actual !== expected) {
  console.error("OpenAPI artifact has drifted. Run: bun run openapi:generate");
  process.exit(1);
}
