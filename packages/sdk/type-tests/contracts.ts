import type { components } from "../src/generated/schema.js";

type CreateDocument = components["schemas"]["CreateDocumentRequest"];
const validCreate = { title: "Plan", operationId: "stable-id" } satisfies CreateDocument;
void validCreate;
// @ts-expect-error operationId is required by the generated contract.
const invalidCreate: CreateDocument = { title: "Plan" };
void invalidCreate;

function conflictRecovery(update: components["schemas"]["SectionUpdateResult"]): string | undefined {
  if (update.status === "conflict") return update.recovery;
  // @ts-expect-error applied results cannot expose conflict-only recovery.
  return update.recovery;
}
void conflictRecovery;
