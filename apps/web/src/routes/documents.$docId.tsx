import { ClientOnly, createFileRoute, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  advanceRealtimeCursor,
  commitGapCursor,
  createSerializedSaveIntent,
  resolveSerializedSave,
  type SerializedSaveState,
} from "../features/editor/editor-sync";
import { SafeMarkdownPreview } from "../features/editor/SafeMarkdownPreview";
import { MilkdownSectionEditor } from "../features/editor/SectionEditor.client";
import {
  heartbeatFn,
  loadDocumentFn,
  logoutFn,
  readSectionFn,
  refreshCollaborationFn,
  setClaimFn,
  updateSectionFn,
} from "../functions/amethyst.functions";

export const Route = createFileRoute("/documents/$docId")({
  loader: ({ params }) => loadDocumentFn({ data: { docId: params.docId } }),
  component: DocumentWorkspace,
});

function DocumentWorkspace() {
  const { docId } = Route.useParams();
  const initial = Route.useLoaderData();
  const navigate = useNavigate();
  const loadSection = useServerFn(readSectionFn);
  const updateSection = useServerFn(updateSectionFn);
  const refresh = useServerFn(refreshCollaborationFn);
  const heartbeat = useServerFn(heartbeatFn);
  const setClaim = useServerFn(setClaimFn);
  const logout = useServerFn(logoutFn);
  const [sections, setSections] = useState(initial.sections);
  const [selected, setSelected] = useState(initial.sections[0]?.sectionId ?? "");
  const [snapshot, setSnapshot] = useState<{ markdown: string; baseVersion: string } | null>(null);
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<"saved" | "dirty" | "saving" | "conflict">("saved");
  const [claims, setClaims] = useState(initial.claims);
  const [presence, setPresence] = useState(initial.presence);
  const [projection, setProjection] = useState(initial.projection);
  const [tab, setTab] = useState<"edit" | "preview" | "markdown">("edit");
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveInFlight = useRef(false);
  const saveState = useRef<SerializedSaveState>({
    sectionId: "",
    generation: 0,
    revision: 0,
    markdown: "",
    baseVersion: "",
    status: "saved",
  });
  const realtimeCursor = useRef(0);
  const selectedRef = useRef(selected);
  const selectedTitle = useMemo(
    () => sections.find((item) => item.sectionId === selected)?.title,
    [sections, selected],
  );

  useEffect(() => {
    if (!selected) return;
    let socket: WebSocket | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const connect = () => {
      if (stopped) return;
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(
        `${protocol}//${location.host}/api/realtime/${encodeURIComponent(docId)}?afterCursor=${realtimeCursor.current}`,
      );
      socket.addEventListener("message", (message) => {
        try {
          const frame = JSON.parse(String(message.data)) as {
            type?: string;
            cursor?: number;
            action?: string;
            event?: { cursor?: number };
          };
          if (frame.type === "event") {
            if (typeof frame.event?.cursor === "number") {
              realtimeCursor.current = advanceRealtimeCursor(realtimeCursor.current, frame);
              socket?.send(JSON.stringify({ type: "ack", cursor: frame.event.cursor }));
            }
            void refresh({ data: { docId, sectionId: selected } }).then((next) => {
              setClaims(next.claims);
              setPresence(next.presence);
              setSections(next.sections);
              setProjection(next.projection);
              if (next.section && status === "saved" && next.section.baseVersion !== snapshot?.baseVersion) {
                saveState.current = { ...saveState.current, ...next.section, status: "saved" };
                setSnapshot(next.section);
                setDraft(next.section.markdown);
              }
            });
          } else if (frame.type === "gap") {
            const recoveredCursor = advanceRealtimeCursor(realtimeCursor.current, frame);
            void refresh({ data: { docId, sectionId: selected } }).then(
              (next) => {
                setClaims(next.claims);
                setPresence(next.presence);
                setSections(next.sections);
                setProjection(next.projection);
                if (next.section && status === "saved") {
                  saveState.current = { ...saveState.current, ...next.section, status: "saved" };
                  setSnapshot(next.section);
                  setDraft(next.section.markdown);
                }
                realtimeCursor.current = commitGapCursor(realtimeCursor.current, recoveredCursor, true);
                socket?.close();
              },
              () => {
                realtimeCursor.current = commitGapCursor(realtimeCursor.current, recoveredCursor, false);
                socket?.close();
              },
            );
          } else if (frame.type === "close" && frame.action === "reauthenticate") {
            stopped = true;
            socket?.close();
          }
        } catch {
          /* Ignore malformed frames; the server closes invalid protocol peers. */
        }
      });
      socket.addEventListener("close", () => {
        if (!stopped) reconnectTimer = setTimeout(connect, 1_000);
      });
    };
    connect();
    return () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [docId, selected, refresh, status, snapshot?.baseVersion]);

  useEffect(() => {
    if (!selected) return;
    selectedRef.current = selected;
    if (saveState.current.sectionId !== selected) {
      saveState.current = {
        sectionId: selected,
        generation: saveState.current.generation + 1,
        revision: 0,
        markdown: "",
        baseVersion: "",
        status: "saved",
      };
    }
    const generation = saveState.current.generation;
    void loadSection({ data: { docId, sectionId: selected } }).then((next) => {
      if (saveState.current.generation !== generation || saveState.current.sectionId !== selected) return;
      saveState.current = { ...saveState.current, ...next, status: "saved" };
      setSnapshot(next);
      setDraft(next.markdown);
      setStatus("saved");
    });
  }, [docId, selected, loadSection]);

  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    },
    [selected],
  );

  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        await heartbeat({ data: { docId } });
        const next = await refresh({ data: { docId, sectionId: selected || undefined } });
        setClaims(next.claims);
        setPresence(next.presence);
        setSections(next.sections);
        setProjection(next.projection);
        if (next.section && status === "saved" && next.section.baseVersion !== snapshot?.baseVersion) {
          saveState.current = { ...saveState.current, ...next.section, status: "saved" };
          setSnapshot(next.section);
          setDraft(next.section.markdown);
        }
      } catch {
        /* Session and reconnect state is surfaced on the next action. */
      }
    }, 2_000);
    return () => clearInterval(timer);
  }, [docId, selected, status, snapshot?.baseVersion, heartbeat, refresh]);

  const drainSaves = async () => {
    if (saveInFlight.current || saveState.current.status === "conflict" || !saveState.current.baseVersion)
      return;
    saveInFlight.current = true;
    let shouldContinue = true;
    while (shouldContinue) {
      const intent = createSerializedSaveIntent(saveState.current);
      saveState.current = { ...saveState.current, status: "saving" };
      if (saveState.current.generation === intent.generation) setStatus("saving");
      try {
        const result = await updateSection({
          data: {
            docId,
            sectionId: intent.sectionId,
            markdown: intent.markdown,
            baseVersion: intent.baseVersion,
          },
        });
        const resolved = resolveSerializedSave(saveState.current, intent, result);
        saveState.current = resolved.state;
        const stillSelected =
          resolved.state.sectionId === selectedRef.current && resolved.state.generation === intent.generation;
        if (stillSelected) {
          setStatus(resolved.state.status);
          setDraft(resolved.state.markdown);
          if (result.status === "applied") {
            setSnapshot({ markdown: resolved.state.markdown, baseVersion: resolved.state.baseVersion });
          }
        }
        shouldContinue = resolved.resave;
        if (result.status === "applied" && stillSelected) {
          const next = await refresh({ data: { docId, sectionId: intent.sectionId } });
          if (saveState.current.generation === intent.generation) setProjection(next.projection);
        }
      } catch {
        if (
          saveState.current.generation === intent.generation &&
          saveState.current.sectionId === intent.sectionId
        ) {
          saveState.current = { ...saveState.current, status: "conflict" };
          setStatus("conflict");
        }
        shouldContinue = false;
      }
    }
    saveInFlight.current = false;
    if (saveState.current.status === "dirty") queueMicrotask(() => void drainSaves());
  };

  const queueSave = (markdown: string) => {
    saveState.current = {
      ...saveState.current,
      markdown,
      revision: saveState.current.revision + 1,
      status: "dirty",
    };
    setDraft(markdown);
    setStatus("dirty");
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void drainSaves(), 650);
  };

  const recover = async () => {
    const [current, next] = await Promise.all([
      loadSection({ data: { docId, sectionId: selected } }),
      refresh({ data: { docId, sectionId: selected } }),
    ]);
    setSnapshot(current);
    setDraft(current.markdown);
    saveState.current = { ...saveState.current, ...current, revision: 0, status: "saved" };
    setProjection(next.projection);
    setStatus("saved");
  };

  const selectSection = (sectionId: string) => {
    if (sectionId === selectedRef.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    selectedRef.current = sectionId;
    saveState.current = {
      sectionId,
      generation: saveState.current.generation + 1,
      revision: 0,
      markdown: "",
      baseVersion: "",
      status: "saved",
    };
    setSnapshot(null);
    setDraft("");
    setStatus("saved");
    setSelected(sectionId);
  };

  return (
    <main id="main" className="workspace">
      <header className="topbar">
        <div>
          <span className="gem">◆</span>
          <strong>{initial.metadata.title}</strong>
        </div>
        <div className="top-actions">
          <span className={`save ${status}`}>{status === "saved" ? "Saved" : status}</span>
          <button
            type="button"
            className="quiet"
            onClick={async () => {
              await logout();
              await navigate({ to: "/" });
            }}
          >
            Log out
          </button>
        </div>
      </header>
      <aside className="sidebar" aria-label="Document sections">
        <p className="eyebrow">Sections</p>
        <nav>
          {sections.map((section) => (
            <button
              type="button"
              key={section.sectionId}
              className={selected === section.sectionId ? "section active" : "section"}
              onClick={() => selectSection(section.sectionId)}
            >
              {section.title}
              {claims.some((claim) => claim.sectionId === section.sectionId) && (
                <span title="Claimed">●</span>
              )}
            </button>
          ))}
        </nav>
        <div className="presence">
          <p className="eyebrow">Activity</p>
          {presence.length ? (
            presence.map((person) => (
              <div key={person.agentId}>
                <span className="presence-dot" />
                {person.agentId}
              </div>
            ))
          ) : (
            <p className="muted">No active collaborators</p>
          )}
        </div>
      </aside>
      <section className="document">
        <div className="document-head">
          <div>
            <p className="breadcrumb">{initial.metadata.title} /</p>
            <h1>{selectedTitle ?? "Document"}</h1>
          </div>
          {selected &&
            (claims.some((item) => item.sectionId === selected && item.agentId !== initial.principalId) ? (
              <button
                type="button"
                className="claim"
                disabled
                title="Claims held by another participant cannot be released here"
              >
                Claimed
              </button>
            ) : (
              <button
                type="button"
                className="claim"
                onClick={async () => {
                  const claimed = !claims.some(
                    (item) => item.sectionId === selected && item.agentId === initial.principalId,
                  );
                  await setClaim({ data: { docId, sectionId: selected, claimed } });
                  const next = await refresh({ data: { docId, sectionId: selected } });
                  setClaims(next.claims);
                }}
              >
                {claims.some((item) => item.sectionId === selected && item.agentId === initial.principalId)
                  ? "Release claim"
                  : "Claim section"}
              </button>
            ))}
        </div>
        <div className="tabs" role="tablist" aria-label="Document view">
          {(["edit", "preview", "markdown"] as const).map((name) => (
            <button
              type="button"
              role="tab"
              aria-selected={tab === name}
              key={name}
              onClick={() => setTab(name)}
            >
              {name}
            </button>
          ))}
        </div>
        {status === "conflict" && (
          <div role="alert" className="conflict">
            <strong>This section changed elsewhere.</strong> Your draft has not overwritten the live version.
            Copy anything you need, then{" "}
            <button type="button" onClick={() => void recover()}>
              reload the live section
            </button>
            .
          </div>
        )}
        {snapshot &&
          tab === "edit" &&
          (status === "conflict" ? (
            <textarea
              className="conflict-draft"
              aria-label="Conflicting local draft"
              readOnly
              value={draft}
            />
          ) : (
            <ClientOnly fallback={<p>Loading editor…</p>}>
              <MilkdownSectionEditor
                key={snapshot.baseVersion}
                markdown={draft}
                disabled={false}
                onChange={queueSave}
              />
            </ClientOnly>
          ))}
        {tab === "preview" && <SafeMarkdownPreview markdown={draft} />}
        {tab === "markdown" && (
          <div className="raw">
            <label htmlFor="raw-markdown">Canonical raw Markdown</label>
            <textarea id="raw-markdown" readOnly value={projection.markdown} />
          </div>
        )}
      </section>
    </main>
  );
}
