import { readdir, readFile, stat } from "node:fs/promises";

async function files(root) {
  const entries = await readdir(root);
  return (await Promise.all(entries.map(async (name) => {
    const path = `${root}/${name}`;
    return (await stat(path)).isDirectory() ? files(path) : [path];
  }))).flat();
}

const forbidden = [
  "AmethystClient",
  "authorization: `Bearer",
  "cloudflare:workers",
  "durable-objects",
  "__Host-amethyst_session",
  "x-amethyst-csrf",
];
const output = (await files(new URL("../dist/client", import.meta.url).pathname))
  .filter((path) => path.endsWith(".js"));
for (const path of output) {
  const source = await readFile(path, "utf8");
  const match = forbidden.find((needle) => source.includes(needle));
  if (match) throw new Error(`Production client boundary violation in ${path}: ${match}`);
}
console.log(`Checked ${output.length} production client chunks for server-only imports and credentials.`);
