import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const files = {
  telemetry: "docs/beta/telemetry.md",
  runbook: "docs/beta/design-partner-runbook.md",
  report: "docs/beta/evidence-report-template.md",
  ledger: "docs/beta/event-ledger-template.csv",
  fixture: "test/fixtures/beta/architecture-planning-brief.md",
  issue: ".github/ISSUE_TEMPLATE/beta-finding.yml",
};

const contents = Object.fromEntries(
  await Promise.all(
    Object.entries(files).map(async ([name, path]) => [
      name,
      await readFile(resolve(root, path), "utf8"),
    ]),
  ),
);

const requirements = [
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

for (const [file, text] of requirements) {
  if (!contents[file].includes(text)) {
    throw new Error(`${files[file]} is missing required beta-proof contract text: ${text}`);
  }
}

const expectedLedgerHeader =
  "schemaVersion,exerciseId,tenantId,documentId,leadId,occurredAt,event,participantId,surface,sectionId,documentRevision,actionKind,failureKind,outcome,elapsedMs,repeatIntent,evidenceRef,facilitatorNote";

if (contents.ledger.split(/\r?\n/, 1)[0] !== expectedLedgerHeader) {
  throw new Error("docs/beta/event-ledger-template.csv has an unexpected schema");
}

console.log("Beta proof contract is complete.");
