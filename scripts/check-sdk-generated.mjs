import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const directory = mkdtempSync(join(tmpdir(), "amethyst-sdk-"));
const output = join(directory, "schema.d.ts");
try {
  const generated = spawnSync(
    "bun",
    ["run", "--cwd", "packages/sdk", "openapi-typescript", "../../openapi.v1.json", "-o", output],
    { stdio: "inherit" },
  );
  if (generated.status !== 0) process.exit(generated.status ?? 1);
  const expected = readFileSync("packages/sdk/src/generated/schema.d.ts", "utf8");
  const actual = readFileSync(output, "utf8");
  if (actual !== expected) {
    console.error("Generated SDK types have drifted. Run: bun run sdk:generate");
    process.exit(1);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
