import { readFile } from "node:fs/promises";
import process from "node:process";

const REQUIRED_CHECKS = [
  "realtimeRevocation",
  "quotas",
  "observability",
  "rollback",
];
const REQUIRED_SWITCHES = ["writes", "minting", "realtime"];
const SENSITIVE_KEY = /secret|token|cookie|csrf|api.?key|invite/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IMMUTABLE_EVIDENCE =
  /^(github-actions-artifact|private-evidence):\/\/[A-Za-z0-9._/-]+#sha256=[0-9a-f]{64}$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function requireKeys(value, allowed, path) {
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extras.length > 0) throw new Error(`${path} has unsupported fields: ${extras.join(", ")}`);
}

function requireObject(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value;
}

function requireString(value, path) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} must be a non-empty string`);
  return value;
}

function requireTimestamp(value, path) {
  const timestamp = requireString(value, path);
  if (!UTC_TIMESTAMP.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
    throw new Error(`${path} must be a canonical UTC timestamp`);
  }
  return timestamp;
}

function requireEvidenceRef(value, path, evidenceRefs) {
  const reference = requireString(value, path);
  if (!IMMUTABLE_EVIDENCE.test(reference)) {
    throw new Error(`${path} must be an immutable hashed evidence reference`);
  }
  if (evidenceRefs.has(reference)) throw new Error(`${path} duplicates another evidence reference`);
  evidenceRefs.add(reference);
}

function requirePassedEvidence(value, path, evidenceRefs) {
  const check = requireObject(value, path);
  requireKeys(check, ["status", "evidenceRef", "verifiedAt"], path);
  if (check.status !== "passed") throw new Error(`${path}.status must be passed`);
  requireEvidenceRef(check.evidenceRef, `${path}.evidenceRef`, evidenceRefs);
  requireTimestamp(check.verifiedAt, `${path}.verifiedAt`);
}

function rejectSensitiveFields(value, path = "record") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectSensitiveFields(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) throw new Error(`${path}.${key} is a forbidden sensitive field`);
    rejectSensitiveFields(item, `${path}.${key}`);
  }
}

export function validateStagingReleaseRecord(input) {
  const record = requireObject(input, "record");
  rejectSensitiveFields(record);
  requireKeys(
    record,
    [
      "schemaVersion",
      "environment",
      "accountId",
      "gitRevision",
      "operator",
      "deployedAt",
      "workers",
      "remoteSmoke",
      "targetedChecks",
      "accepted",
    ],
    "record",
  );
  if (record.schemaVersion !== 1) throw new Error("record.schemaVersion must be 1");
  if (record.environment !== "staging") throw new Error("record.environment must be staging");
  if (!/^[0-9a-f]{32}$/i.test(requireString(record.accountId, "record.accountId"))) {
    throw new Error("record.accountId must be a Cloudflare account ID");
  }
  if (!/^[0-9a-f]{40}$/i.test(requireString(record.gitRevision, "record.gitRevision"))) {
    throw new Error("record.gitRevision must be a full commit SHA");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requireString(record.operator, "record.operator"))) {
    throw new Error("record.operator must be a portable identifier");
  }
  requireTimestamp(record.deployedAt, "record.deployedAt");

  const workers = requireObject(record.workers, "record.workers");
  requireKeys(workers, ["api", "web"], "record.workers");
  for (const workerName of ["api", "web"]) {
    const worker = requireObject(workers[workerName], `record.workers.${workerName}`);
    requireKeys(worker, ["versionId", "deploymentId"], `record.workers.${workerName}`);
    if (!UUID.test(requireString(worker.versionId, `record.workers.${workerName}.versionId`))) {
      throw new Error(`record.workers.${workerName}.versionId must be a UUID`);
    }
    if (!UUID.test(requireString(worker.deploymentId, `record.workers.${workerName}.deploymentId`))) {
      throw new Error(`record.workers.${workerName}.deploymentId must be a UUID`);
    }
  }
  const evidenceRefs = new Set();
  requirePassedEvidence(record.remoteSmoke, "record.remoteSmoke", evidenceRefs);
  const checks = requireObject(record.targetedChecks, "record.targetedChecks");
  requireKeys(checks, [...REQUIRED_CHECKS, "killSwitches"], "record.targetedChecks");
  for (const name of REQUIRED_CHECKS) {
    requirePassedEvidence(checks[name], `record.targetedChecks.${name}`, evidenceRefs);
  }
  const switches = requireObject(checks.killSwitches, "record.targetedChecks.killSwitches");
  requireKeys(switches, REQUIRED_SWITCHES, "record.targetedChecks.killSwitches");
  for (const name of REQUIRED_SWITCHES) {
    const path = `record.targetedChecks.killSwitches.${name}`;
    const check = requireObject(switches[name], path);
    requireKeys(
      check,
      [
        "status",
        "verifiedAt",
        "beforeVersionId",
        "disabledVersionId",
        "restoredVersionId",
        "blockedOperationRef",
        "safetyOperationRef",
        "restoredOperationRef",
      ],
      path,
    );
    if (check.status !== "passed") throw new Error(`${path}.status must be passed`);
    requireTimestamp(check.verifiedAt, `${path}.verifiedAt`);
    const versions = ["beforeVersionId", "disabledVersionId", "restoredVersionId"].map((field) => {
      const version = requireString(check[field], `${path}.${field}`);
      if (!UUID.test(version)) throw new Error(`${path}.${field} must be a UUID`);
      return version;
    });
    if (new Set(versions).size !== versions.length) {
      throw new Error(`${path} must identify distinct before, disabled, and restored versions`);
    }
    for (const field of ["blockedOperationRef", "safetyOperationRef", "restoredOperationRef"]) {
      requireEvidenceRef(check[field], `${path}.${field}`, evidenceRefs);
    }
  }
  if (record.accepted !== true) throw new Error("record.accepted must be true");
  return record;
}

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error("Usage: check-staging-release-record.mjs <record.json>");
  const record = JSON.parse(await readFile(path, "utf8"));
  validateStagingReleaseRecord(record);
  process.stdout.write(`Staging release record is complete: ${path}\n`);
}

if (import.meta.main) await main();
