import { describe, expect, it } from "vitest";
import {
  BETA_PROOF_REQUIREMENTS,
  EXPECTED_LEDGER_HEADER,
  validateBetaProof,
} from "../../scripts/check-beta-proof.mjs";

function validContents() {
  const contents: Record<string, string> = {};
  for (const [file, text] of BETA_PROOF_REQUIREMENTS) {
    contents[file] = `${contents[file] ?? ""}${text}\n`;
  }
  contents.ledger = `${EXPECTED_LEDGER_HEADER}\n`;
  return contents;
}

describe("beta-proof verifier", () => {
  it("accepts contents satisfying every required contract text", () => {
    const contents = validContents();
    expect(validateBetaProof(contents)).toBe(contents);
  });

  it("rejects a missing required text and names the file and text", () => {
    const contents = validContents();
    contents.runbook = (contents.runbook ?? "").replace("partner-owned real initiative", "something else");
    expect(() => validateBetaProof(contents)).toThrow(
      "docs/beta/design-partner-runbook.md is missing required beta-proof contract text: partner-owned real initiative",
    );
  });

  it("rejects a missing file entirely", () => {
    const contents = validContents();
    delete contents.telemetry;
    expect(() => validateBetaProof(contents)).toThrow(
      "docs/beta/telemetry.md is missing required beta-proof contract text",
    );
  });

  it("rejects a missing ledger with a descriptive error, not a TypeError", () => {
    const contents = validContents();
    delete contents.ledger;
    expect(() => validateBetaProof(contents)).toThrow("docs/beta/event-ledger-template.csv is missing");
  });

  it("rejects a ledger with an unexpected header", () => {
    const contents = validContents();
    contents.ledger = "schemaVersion,exerciseId\n";
    expect(() => validateBetaProof(contents)).toThrow(
      "docs/beta/event-ledger-template.csv has an unexpected schema",
    );
  });

  it("accepts a CRLF ledger header", () => {
    const contents = validContents();
    contents.ledger = `${EXPECTED_LEDGER_HEADER}\r\n`;
    expect(validateBetaProof(contents)).toBe(contents);
  });
});
