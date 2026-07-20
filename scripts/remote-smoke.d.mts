export interface RemoteSmokeOptions {
  origin: string;
  webOrigin: string;
  adminSecret: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  expectedEnvironment?: "local" | "staging";
  requestTimeoutMs?: number;
}

export interface RemoteSmokeResult {
  status: "passed";
  origin: string;
  durationMs: number;
  checks: Array<{ name: string; durationMs: number; status: "passed" }>;
}

export function runRemoteSmoke(options: RemoteSmokeOptions): Promise<RemoteSmokeResult>;
