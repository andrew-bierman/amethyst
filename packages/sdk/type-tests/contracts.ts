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

import {
  AmethystClient,
  type AmethystRealtimeOptions,
  type AmethystRetryOptions,
  type AmethystWebSocketLike,
} from "../src/index.js";

const retryOptions: AmethystRetryOptions = { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100, jitter: false };
void retryOptions;
// @ts-expect-error maxAttempts must be a number.
const badRetry: AmethystRetryOptions = { maxAttempts: "3" };
void badRetry;

const realtimeOptions: AmethystRealtimeOptions = {
  afterCursor: 0,
  reconnect: { maxAttempts: 2, baseDelayMs: 1, jitter: false },
  onGap: (gap) => gap.cursor,
  onClose: (frame) => void frame.reason,
  createWebSocket: (url) => ({ url, readyState: 1, send() {}, close() {}, addEventListener() {}, removeEventListener() {} }) as unknown as AmethystWebSocketLike,
};
void realtimeOptions;
// @ts-expect-error onGap must return a number.
const badRealtime: AmethystRealtimeOptions = { onGap: () => "cursor" };
void badRealtime;

const client = new AmethystClient({
  origin: "https://worker.example",
  agentId: "agent",
  apiKey: "key",
  retry: { maxAttempts: 2 },
});
async function typeCheckHelpers(): Promise<void> {
  const claimed: string = await client.withSectionClaim("doc", "section", (snapshot) => snapshot.markdown);
  void claimed;
  // @ts-expect-error callback receives a SectionSnapshot, not a string.
  await client.withSectionClaim("doc", "section", (snapshot: string) => snapshot);
  const result = await client.updateSectionWithReconcile("doc", "section", (snapshot) => snapshot.markdown);
  if (result.status === "conflict") void result.recovery;
  // @ts-expect-error applied results have no recovery field.
  else void result.recovery;
  const events = client.subscribeDocumentRealtime("doc");
  for await (const event of events) void event.cursor;
  const polling = client.subscribeDocumentEvents("doc");
  for await (const event of polling) void event.cursor;
}
void typeCheckHelpers;
