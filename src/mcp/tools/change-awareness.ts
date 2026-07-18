/**
 * Change-awareness handlers (U6/R10/R11/R15): `subscribe` and `getDiffSince`.
 *
 * These are plain, directly-callable, well-typed functions -- NOT yet wired
 * into a real MCP server (that's U7's job). U7 will register them as MCP
 * tools and adapt `subscribe`'s async iterable into an actual SSE HTTP
 * response.
 *
 * Both reject before touching any SectionDO or opening any WebSocket when
 * `docId` isn't a known document or `callerAgentId` isn't a collaborator on
 * it (R15): each calls `assertAccessible` first, which is a side-effect-free
 * check (no presence touch, no persist) so it's safe to use purely as a gate.
 */

import type { ChangeNotification } from "../../durable-objects/section-do.ts";
import { sectionDoName } from "../../durable-objects/section-routing.ts";
import type { Env } from "../../types.ts";
import { assertKnownDocument } from "./shared.ts";

export type { ChangeNotification } from "../../durable-objects/section-do.ts";

/**
 * Verifies `docId` is a known document (`DocumentNotFoundError` otherwise)
 * and that `callerAgentId` is a collaborator on it (`NotCollaboratorError`
 * otherwise, via the coordinator's own check, propagated across the RPC
 * boundary) before any SectionDO or WebSocket is touched -- matching the
 * same two-step gate every other tool module (`documents.ts`, `sections.ts`,
 * `coordination.ts`) applies via `assertKnownDocument` before proxying to
 * the coordinator.
 */
async function assertAccessible(env: Env, docId: string, callerAgentId: string): Promise<void> {
  await assertKnownDocument(env, docId);
  const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
  await coordinator.assertCollaborator(callerAgentId);
}

/**
 * Converts a raw WebSocket's `message`/`close`/`error` events into a
 * pull-based async iterable of parsed `ChangeNotification`s -- the most
 * natural shape in a Workers environment, and easy to unit test with
 * `for await`, without depending on any live MCP/SSE server (which doesn't
 * exist yet -- that's U7's job).
 *
 * Messages are queued if produced faster than they're consumed; the
 * iterable completes (without error) when the underlying WebSocket closes,
 * and rejects if the WebSocket reports an error before ever closing.
 */
function toChangeNotificationStream(ws: WebSocket): AsyncIterable<ChangeNotification> {
  const queue: ChangeNotification[] = [];
  let pendingResolve: (() => void) | null = null;
  let closed = false;
  let failure: unknown;

  const wake = () => {
    if (pendingResolve === null) return;
    const resolve = pendingResolve;
    pendingResolve = null;
    resolve();
  };

  ws.addEventListener("message", (event: MessageEvent) => {
    const raw =
      typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
    queue.push(JSON.parse(raw) as ChangeNotification);
    wake();
  });
  ws.addEventListener("close", () => {
    closed = true;
    wake();
  });
  ws.addEventListener("error", () => {
    failure = new Error("WebSocket connection to SectionDO errored.");
    closed = true;
    wake();
  });

  return {
    [Symbol.asyncIterator](): AsyncIterator<ChangeNotification> {
      return {
        async next(): Promise<IteratorResult<ChangeNotification>> {
          while (queue.length === 0 && !closed) {
            await new Promise<void>((resolve) => {
              pendingResolve = resolve;
            });
          }
          if (queue.length > 0) {
            return { value: queue.shift()!, done: false };
          }
          if (failure !== undefined) throw failure;
          return { value: undefined, done: true };
        },
        // Standard async-iterator cleanup hook: invoked automatically by
        // `for await...of` on an early `break`/`return`/thrown error, and
        // callable directly otherwise. Closes the underlying WebSocket so
        // the connection to the SectionDO doesn't leak once the consumer is
        // done -- there is no other point in this API where that happens.
        async return(): Promise<IteratorResult<ChangeNotification>> {
          closed = true;
          wake();
          ws.close();
          return { value: undefined, done: true };
        },
      };
    },
  };
}

/**
 * Subscribes `callerAgentId` to change notifications on `sectionId` (U6/R10).
 *
 * Verifies collaborator status against the coordinator FIRST (R15) -- only
 * once that passes does this open a WebSocket connection to the target
 * SectionDO (via a `fetch()` call carrying the `Upgrade: websocket` header,
 * matching the fetch handler `SectionDurableObject` implements). Returns an
 * async iterable of `ChangeNotification`s; U7 will adapt this into an
 * agent-facing SSE stream.
 */
export async function subscribe(
  env: Env,
  docId: string,
  sectionId: string,
  callerAgentId: string,
): Promise<AsyncIterable<ChangeNotification>> {
  await assertAccessible(env, docId, callerAgentId);

  const stub = env.SECTION_DO.getByName(sectionDoName(docId, sectionId));
  const response = await stub.fetch("https://section-do/subscribe", {
    headers: { Upgrade: "websocket" },
  });

  const ws = response.webSocket;
  if (!ws) {
    throw new Error("SectionDO did not accept the WebSocket upgrade for subscribe().");
  }
  ws.accept();

  return toChangeNotificationStream(ws);
}

/**
 * Returns the markdown-level unified diff of what changed in `sectionId`
 * since `version` (U6/R11), gated on the same collaborator check as
 * `subscribe` (R15). Wraps `SectionDurableObject.diffSince` directly --
 * no transformation beyond the collaborator gate.
 */
export async function getDiffSince(
  env: Env,
  docId: string,
  sectionId: string,
  version: string,
  callerAgentId: string,
): Promise<string> {
  await assertAccessible(env, docId, callerAgentId);

  const stub = env.SECTION_DO.getByName(sectionDoName(docId, sectionId));
  return stub.diffSince(version);
}
