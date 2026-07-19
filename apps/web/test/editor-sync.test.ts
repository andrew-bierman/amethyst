import { describe, expect, it } from "vitest";
import {
  advanceRealtimeCursor,
  commitGapCursor,
  createSaveIntent,
  createSerializedSaveIntent,
  receiveRemote,
  receiveSave,
  resolveSerializedSave,
} from "../src/features/editor/editor-sync";

describe("editor synchronization", () => {
  it("never replaces an unsaved local draft with a remote snapshot", () => {
    const dirty = { markdown: "local", baseVersion: "v1", status: "dirty" as const };
    expect(receiveRemote(dirty, "remote", "v2")).toBe(dirty);
  });

  it("captures a save's section and version and advances event/gap cursors monotonically", () => {
    expect(createSaveIntent("section-a", "v1", "draft")).toEqual({
      sectionId: "section-a",
      baseVersion: "v1",
      markdown: "draft",
    });
    expect(advanceRealtimeCursor(4, { type: "event", event: { cursor: 5 } })).toBe(5);
    expect(advanceRealtimeCursor(5, { type: "gap", cursor: 12 })).toBe(12);
    expect(advanceRealtimeCursor(12, { type: "event", event: { cursor: 3 } })).toBe(12);
    expect(commitGapCursor(5, 12, false)).toBe(5);
    expect(commitGapCursor(5, 12, true)).toBe(12);
  });

  it("keeps a stale draft visible until the user explicitly reloads", () => {
    const saving = { markdown: "my draft", baseVersion: "v1", status: "saving" as const };
    expect(receiveSave(saving, { status: "conflict", markdown: "live", baseVersion: "v2" })).toEqual({
      ...saving,
      status: "conflict",
    });
  });

  it("ignores an old section response and serializes a newer draft onto the applied base", () => {
    const first = {
      sectionId: "a",
      generation: 1,
      revision: 1,
      markdown: "one",
      baseVersion: "v1",
      status: "saving" as const,
    };
    const intent = createSerializedSaveIntent(first);
    const switched = { ...first, sectionId: "b", generation: 2, markdown: "other", baseVersion: "b1" };
    expect(
      resolveSerializedSave(switched, intent, { status: "applied", markdown: "one", baseVersion: "v2" }),
    ).toEqual({ state: switched, resave: false });

    const newer = { ...first, revision: 2, markdown: "two", status: "dirty" as const };
    expect(
      resolveSerializedSave(newer, intent, { status: "applied", markdown: "one", baseVersion: "v2" }),
    ).toEqual({
      state: { ...newer, baseVersion: "v2", status: "dirty" },
      resave: true,
    });
  });

  it("retains the latest local text when an in-flight save conflicts", () => {
    const first = {
      sectionId: "a",
      generation: 1,
      revision: 1,
      markdown: "one",
      baseVersion: "v1",
      status: "saving" as const,
    };
    const newer = { ...first, revision: 3, markdown: "latest", status: "dirty" as const };
    expect(
      resolveSerializedSave(newer, createSerializedSaveIntent(first), {
        status: "conflict",
        markdown: "live",
        baseVersion: "v9",
      }).state,
    ).toMatchObject({ markdown: "latest", status: "conflict" });
  });
});
