import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useRef, useState } from "react";
import { DocumentCard } from "../features/workspace/DocumentCard";
import {
  type CreateAttempt,
  createAttempt,
  documentTitle,
  INITIAL_SECTIONS_LIMIT,
  splitSectionLines,
  TITLE_MAX_LENGTH,
} from "../features/workspace/input";
import stylesheet from "../features/workspace/workspace.css?url";
import { humanSignOutFn, loadHumanAuthFn } from "../functions/human-auth.functions";
import { createDocumentFn, endEditorSessionFn, loadWorkspaceFn } from "../functions/workspace.functions";

export const Route = createFileRoute("/workspace")({
  loader: async () => {
    const auth = await loadHumanAuthFn();
    if (!auth.session) throw redirect({ to: "/sign-in", search: { returnTo: "/workspace" } });
    const activeId = auth.session.session.activeOrganizationId;
    const organization = auth.organizations.find((candidate) => candidate.id === activeId);
    if (!organization) throw redirect({ to: "/organizations" });

    const workspace = await loadWorkspaceFn();
    if (workspace.status === "signed-out") {
      throw redirect({ to: "/sign-in", search: { returnTo: "/workspace" } });
    }
    if (workspace.status === "tenant-required") throw redirect({ to: "/organizations" });
    return {
      email: auth.session.user.email,
      organizationName: organization.name,
      documents: workspace.status === "ready" ? workspace.documents : [],
      loadError: workspace.status === "unavailable" ? workspace.message : "",
    };
  },
  head: () => ({
    meta: [{ title: "Workspace · Amethyst" }],
    links: [{ rel: "stylesheet", href: stylesheet }],
  }),
  component: Workspace,
});

function Workspace() {
  const initial = Route.useLoaderData();
  const createDocument = useServerFn(createDocumentFn);
  const signOut = useServerFn(humanSignOutFn);
  const endEditorSession = useServerFn(endEditorSessionFn);
  const navigate = useNavigate();
  const attempt = useRef<CreateAttempt | null>(null);
  const [documents, setDocuments] = useState(initial.documents);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  return (
    <main id="main" className="org-page">
      <header className="org-header">
        <Link className="brand-link" to="/">
          ◆ Amethyst
        </Link>
        <div className="ws-header-actions">
          <Link to="/organizations">Switch organization</Link>
          <button
            className="quiet"
            type="button"
            onClick={async () => {
              setError("");
              try {
                // A document opened from here keeps its own session; it must not outlive this sign-in.
                await endEditorSession();
                await signOut();
                await navigate({ to: "/sign-in", search: { returnTo: "/workspace" } });
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "Unable to sign out.");
              }
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <div className="org-panel ws-panel">
        <p className="eyebrow">{initial.organizationName}</p>
        <h1>Workspace</h1>
        <p className="muted">Signed in as {initial.email}.</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <section aria-labelledby="new-document-title">
          <h2 id="new-document-title">New document</h2>
          <form
            className="auth-form"
            aria-busy={busy}
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              const form = event.currentTarget;
              const values = new FormData(form);
              setBusy(true);
              setError("");
              setStatus("");
              try {
                attempt.current = createAttempt(
                  attempt.current,
                  documentTitle(String(values.get("title") ?? "")),
                );
                const created = await createDocument({
                  data: {
                    ...attempt.current,
                    sections: splitSectionLines(String(values.get("sections") ?? "")),
                  },
                });
                attempt.current = null;
                setDocuments((current) =>
                  current.some((document) => document.docId === created.docId)
                    ? current
                    : [...current, { docId: created.docId, title: created.title }],
                );
                setStatus(
                  created.missingSections.length > 0
                    ? `Created “${created.title}”, but these sections could not be added: ${created.missingSections.join(", ")}. Add them from the document below.`
                    : `Created “${created.title}”.`,
                );
                form.reset();
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "Unable to create the document.");
              } finally {
                setBusy(false);
              }
            }}
          >
            <label htmlFor="document-title">Document title</label>
            <input id="document-title" name="title" required maxLength={TITLE_MAX_LENGTH} />
            <label htmlFor="document-sections">Initial sections</label>
            <textarea
              id="document-sections"
              name="sections"
              rows={3}
              defaultValue="Overview"
              aria-describedby="sections-help"
            />
            <p id="sections-help" className="field-help">
              One title per line, up to {INITIAL_SECTIONS_LIMIT}. The editor needs at least one section.
            </p>
            <button type="submit" disabled={busy}>
              {busy ? "Creating…" : "Create document"}
            </button>
          </form>
          <p className="ws-status" role="status">
            {status}
          </p>
        </section>

        <section aria-labelledby="documents-title">
          <h2 id="documents-title">Documents</h2>
          {initial.loadError && (
            <p className="error" role="alert">
              Your documents could not be loaded. {initial.loadError}
            </p>
          )}
          {documents.length > 0 ? (
            <ul className="ws-documents">
              {documents.map((document) => (
                <DocumentCard key={document.docId} docId={document.docId} title={document.title} />
              ))}
            </ul>
          ) : (
            !initial.loadError && (
              <div className="notice">
                <h3>No documents yet</h3>
                <p>Create one above, then invite a person or connect an agent to it.</p>
              </div>
            )
          )}
        </section>
      </div>
    </main>
  );
}
