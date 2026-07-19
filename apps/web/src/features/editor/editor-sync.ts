export type EditorSyncState = {
  markdown: string;
  baseVersion: string;
  status: "saved" | "dirty" | "saving" | "conflict";
};

export function receiveRemote(
  state: EditorSyncState,
  markdown: string,
  baseVersion: string,
): EditorSyncState {
  if (state.status !== "saved" || state.baseVersion === baseVersion) return state;
  return { markdown, baseVersion, status: "saved" };
}

export function receiveSave(
  state: EditorSyncState,
  result: { status: "applied" | "conflict"; markdown: string; baseVersion: string },
): EditorSyncState {
  return result.status === "conflict"
    ? { ...state, status: "conflict" }
    : { markdown: result.markdown, baseVersion: result.baseVersion, status: "saved" };
}

export function createSaveIntent(sectionId: string, baseVersion: string, markdown: string) {
  return { sectionId, baseVersion, markdown } as const;
}

export type SerializedSaveState = EditorSyncState & {
  sectionId: string;
  generation: number;
  revision: number;
};
export type SerializedSaveIntent = ReturnType<typeof createSerializedSaveIntent>;

export function createSerializedSaveIntent(state: SerializedSaveState) {
  return {
    sectionId: state.sectionId,
    baseVersion: state.baseVersion,
    markdown: state.markdown,
    generation: state.generation,
    revision: state.revision,
  } as const;
}

export function resolveSerializedSave(
  current: SerializedSaveState,
  intent: SerializedSaveIntent,
  result: { status: "applied" | "conflict"; markdown: string; baseVersion: string },
): { state: SerializedSaveState; resave: boolean } {
  if (current.generation !== intent.generation || current.sectionId !== intent.sectionId) {
    return { state: current, resave: false };
  }
  if (result.status === "conflict") {
    return { state: { ...current, status: "conflict" }, resave: false };
  }
  if (current.revision > intent.revision) {
    return { state: { ...current, baseVersion: result.baseVersion, status: "dirty" }, resave: true };
  }
  return {
    state: { ...current, markdown: result.markdown, baseVersion: result.baseVersion, status: "saved" },
    resave: false,
  };
}

export function advanceRealtimeCursor(
  current: number,
  frame: { type?: string; cursor?: number; event?: { cursor?: number } },
) {
  const candidate =
    frame.type === "event" ? frame.event?.cursor : frame.type === "gap" ? frame.cursor : undefined;
  return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= current
    ? candidate
    : current;
}

export function commitGapCursor(current: number, recovered: number, refreshSucceeded: boolean) {
  return refreshSucceeded ? Math.max(current, recovered) : current;
}
