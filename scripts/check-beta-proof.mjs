import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const BETA_PROOF_FILES = {
  telemetry: "docs/beta/telemetry.md",
  runbook: "docs/beta/design-partner-runbook.md",
  report: "docs/beta/evidence-report-template.md",
  ledger: "docs/beta/event-ledger-template.csv",
  fixture: "test/fixtures/beta/architecture-planning-brief.md",
  issue: ".github/ISSUE_TEMPLATE/beta-finding.yml",
};

export const BETA_PROOF_REQUIREMENTS = [
  ["telemetry", "at least two distinct participants using two distinct surfaces"],
  ["telemetry", "A manual handoff includes files, pasted text, chat summaries"],
  ["runbook", "partner-owned real initiative"],
  ["runbook", "independently accepted review-ready Markdown artifact"],
  ["runbook", "`inconclusive`"],
  ["runbook", "`invalid`"],
  ["report", "Independent intended recipient accepts without reconstruction"],
  ["report", "Credential/invite revocation verification"],
  ["fixture", "cannot support a U8 product decision"],
  ["issue", "Partner approval is recorded"],
  ["issue", "The link is access-controlled and has a deletion date"],
];

export const EXPECTED_LEDGER_HEADER =
  "schemaVersion,exerciseId,tenantId,documentId,leadId,occurredAt,event,participantId,surface,sectionId,documentRevision,actionKind,failureKind,outcome,elapsedMs,repeatIntent,evidenceRef,facilitatorNote";

export function validateBetaProof(contents) {
  for (const [file, text] of BETA_PROOF_REQUIREMENTS) {
    if (typeof contents[file] !== "string" || !contents[file].includes(text)) {
      throw new Error(`${BETA_PROOF_FILES[file]} is missing required beta-proof contract text: ${text}`);
    }
  }
  if (typeof contents.ledger !== "string") {
    throw new Error(`${BETA_PROOF_FILES.ledger} is missing`);
  }
  if (contents.ledger.split(/\r?\n/, 1)[0] !== EXPECTED_LEDGER_HEADER) {
    throw new Error("docs/beta/event-ledger-template.csv has an unexpected schema");
  }
  return contents;
}

async function main() {
  const contents = Object.fromEntries(
    await Promise.all(
      Object.entries(BETA_PROOF_FILES).map(async ([name, path]) => [
        name,
        await readFile(resolve(root, path), "utf8"),
      ]),
    ),
  );
  validateBetaProof(contents);
  console.log("Beta proof contract is complete.");
}

if (import.meta.main) await main();
