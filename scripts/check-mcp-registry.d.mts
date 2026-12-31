export interface McpRegistryServer {
  [key: string]: unknown;
}

export function validateMcpRegistry(server: unknown, pkg: unknown): McpRegistryServer;
