import { describe, expect, it } from "vitest";
import rawPackageJson from "../../package.json";
import rawServerJson from "../../server.json";

interface RegistryHeader {
  name: string;
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  value?: string;
  variables?: Record<string, { isRequired?: boolean; isSecret?: boolean; description?: string }>;
}

interface RegistryRemote {
  type?: string;
  url?: string;
  variables?: Record<string, { isRequired?: boolean; description?: string }>;
  headers?: RegistryHeader[];
}

interface ServerJson {
  name?: string;
  title?: string;
  description?: string;
  version?: string;
  repository?: { url?: string; source?: string };
  remotes?: RegistryRemote[];
}

const serverJson = rawServerJson as unknown as ServerJson;
const packageJson = rawPackageJson as unknown as { version?: string };

import { validateMcpRegistry } from "../../scripts/check-mcp-registry.mjs";

function validServer() {
  return JSON.parse(JSON.stringify(serverJson));
}

function validPackage() {
  return JSON.parse(JSON.stringify(packageJson));
}

describe("MCP registry verifier", () => {
  it("accepts the checked-in server.json against package.json", () => {
    const server = validServer();
    expect(validateMcpRegistry(server, validPackage())).toBe(server);
  });

  it("rejects version drift between server.json and package.json", () => {
    const server = validServer();
    server.version = "9.9.9";
    expect(() => validateMcpRegistry(server, validPackage())).toThrow(
      "server.json.version (9.9.9) must match package.json.version",
    );
  });

  it("rejects a repository URL that does not match the registry name", () => {
    const server = validServer();
    server.repository.url = "https://github.com/someone-else/amethyst";
    expect(() => validateMcpRegistry(server, validPackage())).toThrow(
      "server.json.repository.url must match server.json.name",
    );
  });

  it("rejects a hard-coded remote host instead of the {host} template", () => {
    const server = validServer();
    server.remotes[0].url = "https://amethyst.example.workers.dev/mcp";
    expect(() => validateMcpRegistry(server, validPackage())).toThrow(
      "server.json.remotes[0].url must be https://{host}/mcp",
    );
  });

  it("rejects a remote URL that does not end at /mcp", () => {
    for (const url of ["https://{host}/mcp/extra", "https://{host}/mcpXYZ"]) {
      const server = validServer();
      server.remotes[0].url = url;
      expect(() => validateMcpRegistry(server, validPackage())).toThrow(
        "server.json.remotes[0].url must be https://{host}/mcp",
      );
    }
  });

  it("rejects a missing or non-required host variable", () => {
    const server = validServer();
    server.remotes[0].variables.host.isRequired = false;
    expect(() => validateMcpRegistry(server, validPackage())).toThrow(
      "server.json.remotes[0].variables.host.isRequired must be true",
    );
  });

  it("rejects a non-secret or non-Bearer Authorization header", () => {
    const server = validServer();
    const authorization = server.remotes[0].headers.find((h: RegistryHeader) => h.name === "Authorization");
    authorization.isSecret = false;
    expect(() => validateMcpRegistry(server, validPackage())).toThrow("Authorization header must be secret");

    const plain = validServer();
    plain.remotes[0].headers.find((h: RegistryHeader) => h.name === "Authorization").value = "{api_key}";
    expect(() => validateMcpRegistry(plain, validPackage())).toThrow(
      'Authorization header value must be "Bearer {api_key}"',
    );
  });

  it("rejects a missing agent-id header and a required tenant header", () => {
    const missing = validServer();
    missing.remotes[0].headers = missing.remotes[0].headers.filter(
      (h: RegistryHeader) => h.name !== "x-amethyst-agent-id",
    );
    expect(() => validateMcpRegistry(missing, validPackage())).toThrow(
      "server.json.remotes[0].headers must include x-amethyst-agent-id",
    );

    const requiredTenant = validServer();
    requiredTenant.remotes[0].headers.find(
      (h: RegistryHeader) => h.name === "x-amethyst-tenant-id",
    ).isRequired = true;
    expect(() => validateMcpRegistry(requiredTenant, validPackage())).toThrow(
      "x-amethyst-tenant-id header must be optional",
    );
  });

  it("rejects duplicate header names case-insensitively", () => {
    const server = validServer();
    server.remotes[0].headers.push({ ...server.remotes[0].headers[1], name: "X-AMETHYST-AGENT-ID" });
    expect(() => validateMcpRegistry(server, validPackage())).toThrow(
      "server.json.remotes[0].headers has duplicate header x-amethyst-agent-id",
    );
  });
});
