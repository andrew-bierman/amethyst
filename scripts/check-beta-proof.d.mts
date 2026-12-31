export interface BetaProofContents {
  [key: string]: string;
}

export const BETA_PROOF_FILES: Record<string, string>;
export const BETA_PROOF_REQUIREMENTS: Array<[string, string]>;
export const EXPECTED_LEDGER_HEADER: string;

export function validateBetaProof(contents: BetaProofContents): BetaProofContents;
