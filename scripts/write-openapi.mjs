import { writeFile } from "node:fs/promises";
import { serializeOpenApi } from "../src/contracts/openapi.ts";

await writeFile(new URL("../openapi.v1.json", import.meta.url), serializeOpenApi());
