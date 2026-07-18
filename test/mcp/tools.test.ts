import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getDiffSince, subscribe } from "../../src/mcp/tools/change-awareness.ts";
import { REGISTRY_NAME } from "../../src/mcp/tools/shared.ts";

let counter = 0;

/** A fresh document id per test, so tests never share persisted DO storage. */
function freshDocId(): string {
  counter += 1;
  return `test-doc-${counter}`;
}

/**
 * Registers `docId` in the registry (`assertKnownDocument`'s source of
 * truth), matching what `create_document` does in production. Required
 * because these tests exercise `change-awareness.ts` directly against a
 * coordinator DO they set up by hand, bypassing `documents.ts`'s
 * `createDocument` -- without this, every call here would fail
 * `DocumentNotFoundError` before ever reaching the collaborator check.
 */
async function registerDoc(docId: string, creatorAgentId: string): Promise<void> {
  await env.REGISTRY_DO.getByName(REGISTRY_NAME).registerDocument(docId, "Test document", creatorAgentId);
}

/**
 * Awaits `promise`, expecting it to reject, and returns the caught error.
 *
 * Same rationale/technique as `document-coordinator-do.test.ts`'s own
 * `expectRejection`: under the Workers-pool test harness, a rejection that
 * crosses a real RPC boundary (here, `assertCollaborator`'s coordinator
 * call) must have its rejection handler attached synchronously, or the
 * harness's unhandled-rejection tracking flags a false-positive failure.
 * Custom Error subclasses also do NOT survive `instanceof` across that
 * boundary -- `.name`/`.message` do, so assert on those instead.
 */
async function expectRejection(promise: Promise<unknown>): Promise<Error> {
  let error: unknown;
  await promise.catch((e: unknown) => {
    error = e;
  });
  expect(error, "expected the promise to reject, but it resolved").toBeInstanceOf(Error);
  return error as Error;
}

describe("change-awareness MCP tool handlers (U6)", () => {
  it("subscribing to a section, then updating it, delivers a notification with the correct diff", async () => {
    const docId = freshDocId();
    await registerDoc(docId, "agent-a");
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.addCollaborator("agent-a", "agent-a");
    const section = await coordinator.createSection("Section", undefined, "agent-a");

    const initial = await coordinator.getSectionContent(section.sectionId, "agent-a");
    const stream = await subscribe(env, docId, section.sectionId, "agent-a");
    const iterator = stream[Symbol.asyncIterator]();

    const pending = iterator.next();
    const updated = await coordinator.updateSectionContent(
      section.sectionId,
      "New content added.",
      initial.baseVersion,
      "agent-a",
    );

    const result = await pending;
    expect(result.done).toBe(false);
    expect(result.value?.baseVersion).toBe(updated.baseVersion);
    expect(result.value?.diff).toContain("+ New content added.");

    await iterator.return?.();
  });

  it("getDiffSince called with the pre-update version returns exactly that update's diff", async () => {
    const docId = freshDocId();
    await registerDoc(docId, "agent-a");
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.addCollaborator("agent-a", "agent-a");
    const section = await coordinator.createSection("Section", undefined, "agent-a");

    const initial = await coordinator.getSectionContent(section.sectionId, "agent-a");
    await coordinator.updateSectionContent(section.sectionId, "New content.", initial.baseVersion, "agent-a");

    const diff = await getDiffSince(env, docId, section.sectionId, initial.baseVersion, "agent-a");
    expect(diff).toContain("+ New content.");
  });

  it("getDiffSince called with the current version returns an empty diff, not an error", async () => {
    const docId = freshDocId();
    await registerDoc(docId, "agent-a");
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.addCollaborator("agent-a", "agent-a");
    const section = await coordinator.createSection("Section", undefined, "agent-a");

    const initial = await coordinator.getSectionContent(section.sectionId, "agent-a");
    const updated = await coordinator.updateSectionContent(
      section.sectionId,
      "Some content.",
      initial.baseVersion,
      "agent-a",
    );

    const diff = await getDiffSince(env, docId, section.sectionId, updated.baseVersion, "agent-a");
    expect(diff.split("\n").every((line) => line.startsWith("  "))).toBe(true);
  });

  it("two subscribers on the same section both receive the same update notification", async () => {
    const docId = freshDocId();
    await registerDoc(docId, "agent-a");
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.addCollaborator("agent-a", "agent-a");
    await coordinator.addCollaborator("agent-b", "agent-a");
    const section = await coordinator.createSection("Section", undefined, "agent-a");

    const initial = await coordinator.getSectionContent(section.sectionId, "agent-a");
    const streamA = await subscribe(env, docId, section.sectionId, "agent-a");
    const streamB = await subscribe(env, docId, section.sectionId, "agent-b");
    const iteratorA = streamA[Symbol.asyncIterator]();
    const iteratorB = streamB[Symbol.asyncIterator]();

    const pendingA = iteratorA.next();
    const pendingB = iteratorB.next();
    await coordinator.updateSectionContent(
      section.sectionId,
      "Shared update.",
      initial.baseVersion,
      "agent-a",
    );

    const [resultA, resultB] = await Promise.all([pendingA, pendingB]);
    expect(resultA.value).toEqual(resultB.value);
    expect(resultA.value?.diff).toContain("+ Shared update.");

    await Promise.all([iteratorA.return?.(), iteratorB.return?.()]);
  });

  describe("collaborator enforcement (R15)", () => {
    it("rejects subscribe and getDiffSince against an unregistered docId with DocumentNotFoundError, not NotCollaboratorError", async () => {
      const docId = freshDocId(); // deliberately never registered
      const spy = vi.spyOn(env.SECTION_DO, "getByName");
      try {
        const subscribeErr = await expectRejection(subscribe(env, docId, "any-section", "agent-a"));
        expect(subscribeErr.name).toBe("DocumentNotFoundError");
        const diffErr = await expectRejection(
          getDiffSince(env, docId, "any-section", "irrelevant", "agent-a"),
        );
        expect(diffErr.name).toBe("DocumentNotFoundError");
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("rejects subscribe for a non-collaborator before opening any WebSocket to the SectionDO", async () => {
      const docId = freshDocId();
      await registerDoc(docId, "agent-a");
      const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
      await coordinator.addCollaborator("agent-a", "agent-a");
      const section = await coordinator.createSection("Section", undefined, "agent-a");

      const spy = vi.spyOn(env.SECTION_DO, "getByName");
      try {
        const err = await expectRejection(subscribe(env, docId, section.sectionId, "intruder"));
        expect(err.name).toBe("NotCollaboratorError");
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("rejects getDiffSince for a non-collaborator before touching the SectionDO", async () => {
      const docId = freshDocId();
      await registerDoc(docId, "agent-a");
      const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
      await coordinator.addCollaborator("agent-a", "agent-a");
      const section = await coordinator.createSection("Section", undefined, "agent-a");

      const spy = vi.spyOn(env.SECTION_DO, "getByName");
      try {
        const err = await expectRejection(
          getDiffSince(env, docId, section.sectionId, "irrelevant", "intruder"),
        );
        expect(err.name).toBe("NotCollaboratorError");
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });
});
