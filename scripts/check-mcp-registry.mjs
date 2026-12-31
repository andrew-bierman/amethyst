import { readFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function requireObject(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value;
}

function requireNonEmptyString(value, path) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} must be a non-empty string`);
  return value;
}

function headerByName(headers, name) {
  return headers.find((header) => header.name.toLowerCase() === name.toLowerCase());
}

export function validateMcpRegistry(server, pkg) {
  const registry = requireObject(server, "server.json");
  const manifest = requireObject(pkg, "package.json");

  requireNonEmptyString(registry.name, "server.json.name");
  requireNonEmptyString(registry.title, "server.json.title");
  requireNonEmptyString(registry.description, "server.json.description");

  // The registry name is io.github.<owner>/<repo>; the repository URL must
  // name the same owner and repo, so a renamed repo cannot leave a stale
  // registry entry pointing at the wrong project.
  const nameMatch = /^io\.github\.([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(registry.name);
  if (!nameMatch) throw new Error("server.json.name must be io.github.<owner>/<repo>");
  const repository = requireObject(registry.repository, "server.json.repository");
  if (repository.source !== "github") throw new Error("server.json.repository.source must be github");
  const repoUrl = requireNonEmptyString(repository.url, "server.json.repository.url");
  const urlMatch = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(repoUrl);
  if (!urlMatch || urlMatch[1] !== nameMatch[1] || urlMatch[2] !== nameMatch[2]) {
    throw new Error("server.json.repository.url must match server.json.name (io.github.<owner>/<repo>)");
  }

  // Version drift between the registry entry and the package would publish a
  // stale version to clients that pin by server.json.
  const packageVersion = requireNonEmptyString(manifest.version, "package.json.version");
  if (registry.version !== packageVersion) {
    throw new Error(
      `server.json.version (${String(registry.version)}) must match package.json.version (${packageVersion})`,
    );
  }

  if (!Array.isArray(registry.remotes) || registry.remotes.length === 0) {
    throw new Error("server.json.remotes must be a non-empty array");
  }
  for (const [index, remote] of registry.remotes.entries()) {
    const path = `server.json.remotes[${index}]`;
    requireObject(remote, path);
    if (remote.type !== "streamable-http") throw new Error(`${path}.type must be streamable-http`);
    const url = requireNonEmptyString(remote.url, `${path}.url`);
    // The host is deployment-specific, so the URL must template it in and
    // end at /mcp; a hard-coded host would break every other deployment.
    if (!url.startsWith("https://{host}/mcp")) {
      throw new Error(`${path}.url must be https://{host}/mcp (host templated, path /mcp)`);
    }
    const variables = requireObject(remote.variables, `${path}.variables`);
    const host = requireObject(variables.host, `${path}.variables.host`);
    if (host.isRequired !== true) throw new Error(`${path}.variables.host.isRequired must be true`);
    requireNonEmptyString(host.description, `${path}.variables.host.description`);

    const headers = remote.headers;
    if (!Array.isArray(headers) || headers.length === 0) {
      throw new Error(`${path}.headers must be a non-empty array`);
    }
    const seen = new Set();
    for (const [headerIndex, header] of headers.entries()) {
      const headerPath = `${path}.headers[${headerIndex}]`;
      requireObject(header, headerPath);
      const name = requireNonEmptyString(header.name, `${headerPath}.name`).toLowerCase();
      if (seen.has(name)) throw new Error(`${path}.headers has duplicate header ${name}`);
      seen.add(name);
      requireNonEmptyString(header.description, `${headerPath}.description`);
      if (typeof header.isRequired !== "boolean") {
        throw new Error(`${headerPath}.isRequired must be a boolean`);
      }
    }

    // Auth contract (src/mcp/auth.ts): every request needs the bearer key
    // and the agent-id header; the tenant header is optional for legacy keys.
    const authorization = headerByName(headers, "Authorization");
    if (!authorization) throw new Error(`${path}.headers must include Authorization`);
    if (authorization.isRequired !== true) throw new Error("Authorization header must be required");
    if (authorization.isSecret !== true) throw new Error("Authorization header must be secret");
    if (authorization.value !== "Bearer {api_key}") {
      throw new Error('Authorization header value must be "Bearer {api_key}"');
    }
    const authVariables = requireObject(authorization.variables, `${path}.headers.Authorization.variables`);
    const apiKey = requireObject(authVariables.api_key, `${path}.headers.Authorization.variables.api_key`);
    if (apiKey.isRequired !== true) throw new Error("api_key variable must be required");
    if (apiKey.isSecret !== true) throw new Error("api_key variable must be secret");
    requireNonEmptyString(apiKey.description, `${path}.headers.Authorization.variables.api_key.description`);

    const agentId = headerByName(headers, "x-amethyst-agent-id");
    if (!agentId) throw new Error(`${path}.headers must include x-amethyst-agent-id`);
    if (agentId.isRequired !== true) throw new Error("x-amethyst-agent-id header must be required");

    const tenantId = headerByName(headers, "x-amethyst-tenant-id");
    if (!tenantId) throw new Error(`${path}.headers must include x-amethyst-tenant-id`);
    if (tenantId.isRequired !== false) {
      throw new Error("x-amethyst-tenant-id header must be optional (legacy credentials omit it)");
    }
  }
  return registry;
}

async function main() {
  const [serverPath, packagePath] = process.argv.slice(2);
  const server = JSON.parse(await readFile(serverPath ?? resolve(root, "server.json"), "utf8"));
  const pkg = JSON.parse(await readFile(packagePath ?? resolve(root, "package.json"), "utf8"));
  validateMcpRegistry(server, pkg);
  process.stdout.write("MCP registry server.json is consistent with package.json.\n");
}

if (import.meta.main) await main();
