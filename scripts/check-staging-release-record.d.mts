export interface StagingReleaseRecord {
  [key: string]: unknown;
}

export function validateStagingReleaseRecord(input: unknown): StagingReleaseRecord;
