import { describe, expect, it } from "vitest";
import releaseRecordExample from "../../docs/staging-release-record.example.json";
import { validateStagingReleaseRecord } from "../../scripts/check-staging-release-record.mjs";

function validRecord() {
  let evidenceSequence = 0;
  let versionSequence = 0;
  const hash = "a".repeat(64);
  const reference = () => `private-evidence://release/check-${evidenceSequence++}#sha256=${hash}`;
  const evidence = () => ({
    status: "passed",
    verifiedAt: "2026-07-19T00:01:00.000Z",
    evidenceRef: reference(),
  });
  const version = () => `00000000-0000-4000-8000-${String(versionSequence++).padStart(12, "0")}`;
  const switchEvidence = () => ({
    status: "passed",
    verifiedAt: "2026-07-19T00:02:00.000Z",
    beforeVersionId: version(),
    disabledVersionId: version(),
    restoredVersionId: version(),
    blockedOperationRef: reference(),
    safetyOperationRef: reference(),
    restoredOperationRef: reference(),
  });
  return {
    schemaVersion: 1,
    environment: "staging",
    accountId: "a".repeat(32),
    gitRevision: "b".repeat(40),
    operator: "operator-a",
    deployedAt: "2026-07-19T00:00:00.000Z",
    workers: {
      api: {
        versionId: "10000000-0000-4000-8000-000000000000",
        deploymentId: "20000000-0000-4000-8000-000000000000",
      },
      web: {
        versionId: "30000000-0000-4000-8000-000000000000",
        deploymentId: "40000000-0000-4000-8000-000000000000",
      },
    },
    remoteSmoke: evidence(),
    targetedChecks: {
      realtimeRevocation: evidence(),
      quotas: evidence(),
      killSwitches: {
        writes: switchEvidence(),
        minting: switchEvidence(),
        realtime: switchEvidence(),
      },
      observability: evidence(),
      rollback: evidence(),
    },
    accepted: true,
  };
}

describe("staging release record verifier", () => {
  it("keeps the checked-in copy template invalid until every placeholder is replaced", () => {
    expect(() => validateStagingReleaseRecord(releaseRecordExample)).toThrow(
      "accountId must be a Cloudflare account ID",
    );
  });

  it("accepts complete metadata-only release evidence", () => {
    expect(validateStagingReleaseRecord(validRecord())).toMatchObject({ accepted: true });
  });

  it("fails closed on missing evidence or incomplete emergency-switch proof", () => {
    const missing = validRecord();
    delete (missing.targetedChecks as Partial<typeof missing.targetedChecks>).rollback;
    expect(() => validateStagingReleaseRecord(missing)).toThrow(
      "record.targetedChecks.rollback must be an object",
    );
    const incomplete = validRecord();
    incomplete.targetedChecks.killSwitches.writes.restoredVersionId =
      incomplete.targetedChecks.killSwitches.writes.disabledVersionId;
    expect(() => validateStagingReleaseRecord(incomplete)).toThrow("must identify distinct");
  });

  it("rejects sensitive fields even when the rest of the record is valid", () => {
    expect(() => validateStagingReleaseRecord({ ...validRecord(), adminSecret: "must-not-land" })).toThrow(
      "forbidden sensitive field",
    );
  });

  it("rejects mutable, placeholder, and duplicate evidence references", () => {
    const mutable = validRecord();
    mutable.remoteSmoke.evidenceRef = "https://example.test/latest";
    expect(() => validateStagingReleaseRecord(mutable)).toThrow("immutable hashed evidence reference");

    const duplicate = validRecord();
    duplicate.targetedChecks.quotas.evidenceRef = duplicate.targetedChecks.realtimeRevocation.evidenceRef;
    expect(() => validateStagingReleaseRecord(duplicate)).toThrow("duplicates another evidence reference");
  });

  it("rejects noncanonical timestamps and arbitrary Worker identifiers", () => {
    const timestamp = validRecord();
    timestamp.deployedAt = "July 19, 2026";
    expect(() => validateStagingReleaseRecord(timestamp)).toThrow("canonical UTC timestamp");
    const worker = validRecord();
    worker.workers.api.versionId = "latest";
    expect(() => validateStagingReleaseRecord(worker)).toThrow("versionId must be a UUID");
  });
});
