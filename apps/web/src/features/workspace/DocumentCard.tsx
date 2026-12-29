import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { type FormEvent, useId, useState } from "react";
import {
  addSectionFn,
  connectAgentFn,
  createShareInviteFn,
  openInEditorFn,
} from "../../functions/workspace.functions";
import {
  type CredentialMode,
  IDENTIFIER_MAX_LENGTH,
  IDENTIFIER_PATTERN,
  mcpConfigSnippet,
  REASON_MAX_LENGTH,
  TITLE_MAX_LENGTH,
} from "./input";
import { OneTimeSecret } from "./OneTimeSecret";

type Action = "open" | "section" | "invite" | "agent";

interface AgentConnection {
  agentId: string;
  tenantId: string;
  role: string;
  apiKey: string | null;
}

const field = (form: FormData, name: string) => String(form.get(name) ?? "");

export function DocumentCard({ docId, title }: { docId: string; title: string }) {
  const id = useId();
  const navigate = useNavigate();
  const openInEditor = useServerFn(openInEditorFn);
  const addSection = useServerFn(addSectionFn);
  const createShareInvite = useServerFn(createShareInviteFn);
  const connectAgent = useServerFn(connectAgentFn);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [invite, setInvite] = useState<{ inviteToken: string; expiresAt: number } | null>(null);
  const [connection, setConnection] = useState<AgentConnection | null>(null);
  const [credential, setCredential] = useState<CredentialMode>("new");

  const run = async (action: Action, operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(action);
    setError("");
    setStatus("");
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request could not be completed.");
    } finally {
      setBusy(null);
    }
  };

  // React clears `currentTarget` once the handler yields, so read the form up front.
  const submit =
    (action: Action, operation: (values: FormData) => Promise<void>) =>
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const form = event.currentTarget;
      void run(action, async () => {
        await operation(new FormData(form));
        form.reset();
      });
    };

  return (
    <li className="ws-document" aria-busy={busy !== null}>
      <div className="ws-document-head">
        <h3>{title}</h3>
        <button
          type="button"
          className="primary-button"
          disabled={busy !== null}
          aria-label={`Open ${title} in the editor`}
          onClick={() =>
            void run("open", async () => {
              const session = await openInEditor({ data: { docId } });
              await navigate({ to: "/documents/$docId", params: { docId: session.docId } });
            })
          }
        >
          {busy === "open" ? "Opening…" : "Open in editor"}
        </button>
      </div>

      <details>
        <summary>Add a section</summary>
        <form
          className="auth-form"
          onSubmit={submit("section", async (values) => {
            const section = await addSection({ data: { docId, title: field(values, "title") } });
            setStatus(`Added the section “${section.title}”.`);
          })}
        >
          <label htmlFor={`${id}-section`}>Section title</label>
          <input id={`${id}-section`} name="title" required maxLength={TITLE_MAX_LENGTH} />
          <button type="submit" disabled={busy !== null}>
            {busy === "section" ? "Adding…" : "Add section"}
          </button>
        </form>
      </details>

      <details>
        <summary>Invite a person</summary>
        <form
          className="auth-form"
          onSubmit={submit("invite", async (values) => {
            setInvite(null);
            setInvite(
              await createShareInvite({
                data: {
                  docId,
                  label: field(values, "label"),
                  role: field(values, "role"),
                  expiresInSeconds: Number(field(values, "expiresInSeconds")),
                },
              }),
            );
            setStatus("Invitation created.");
          })}
        >
          <label htmlFor={`${id}-label`}>Participant label</label>
          <input
            id={`${id}-label`}
            name="label"
            required
            maxLength={IDENTIFIER_MAX_LENGTH}
            pattern={IDENTIFIER_PATTERN}
            aria-describedby={`${id}-label-help`}
          />
          <p id={`${id}-label-help`} className="field-help">
            Recorded in the invitation audit trail, for example alex-design. No spaces.
          </p>
          <label htmlFor={`${id}-invite-role`}>Access</label>
          <select id={`${id}-invite-role`} name="role" defaultValue="editor">
            <option value="editor">Can edit</option>
            <option value="viewer">Can view</option>
          </select>
          <label htmlFor={`${id}-expiry`}>Expires after</label>
          <select id={`${id}-expiry`} name="expiresInSeconds" defaultValue="3600">
            <option value="900">15 minutes</option>
            <option value="3600">1 hour</option>
            <option value="28800">8 hours</option>
            <option value="86400">24 hours</option>
          </select>
          <button type="submit" disabled={busy !== null}>
            {busy === "invite" ? "Creating…" : "Create invitation"}
          </button>
        </form>
        {invite && (
          <>
            <OneTimeSecret
              key={invite.inviteToken}
              id={`${id}-invite-token`}
              label="Invitation token"
              value={invite.inviteToken}
              onDismiss={() => setInvite(null)}
            />
            <p className="field-help">
              Works once, until {new Date(invite.expiresAt).toLocaleString()}. The participant pastes it on
              the Amethyst home page.
            </p>
          </>
        )}
      </details>

      <details>
        <summary>Connect an agent</summary>
        <form
          className="auth-form"
          onSubmit={submit("agent", async (values) => {
            setConnection(null);
            const connected = await connectAgent({
              data: {
                docId,
                agentId: field(values, "agentId"),
                role: field(values, "role"),
                credential,
                reason: field(values, "reason"),
              },
            });
            setConnection(connected);
            setCredential("new");
            setStatus(`${connected.agentId} now has ${connected.role} access.`);
          })}
        >
          <label htmlFor={`${id}-agent`}>Agent ID</label>
          <input
            id={`${id}-agent`}
            name="agentId"
            required
            maxLength={IDENTIFIER_MAX_LENGTH}
            pattern={IDENTIFIER_PATTERN}
            autoComplete="off"
            aria-describedby={`${id}-agent-help`}
          />
          <p id={`${id}-agent-help`} className="field-help">
            A stable name such as repo-assistant. No spaces.
          </p>
          <label htmlFor={`${id}-agent-role`}>Access</label>
          <select id={`${id}-agent-role`} name="role" defaultValue="editor">
            <option value="editor">Can edit</option>
            <option value="viewer">Can view</option>
          </select>
          <label htmlFor={`${id}-credential`}>Agent key</label>
          <select
            id={`${id}-credential`}
            value={credential}
            aria-describedby={`${id}-credential-help`}
            onChange={(event) => setCredential(event.currentTarget.value === "existing" ? "existing" : "new")}
          >
            <option value="new">Issue a new key</option>
            <option value="existing">It already has a key</option>
          </select>
          <p id={`${id}-credential-help`} className="field-help">
            {credential === "new"
              ? "Requires an organization owner or administrator."
              : "Check the agent ID carefully. Amethyst does not confirm that a key exists for it."}
          </p>
          {credential === "new" && (
            <>
              <label htmlFor={`${id}-reason`}>Audit reason</label>
              <input id={`${id}-reason`} name="reason" required maxLength={REASON_MAX_LENGTH} />
            </>
          )}
          <button type="submit" disabled={busy !== null}>
            {busy === "agent" ? "Connecting…" : "Connect agent"}
          </button>
        </form>
        {connection?.apiKey && (
          <OneTimeSecret
            key={connection.apiKey}
            id={`${id}-agent-key`}
            label={`Key for ${connection.agentId}`}
            value={connection.apiKey}
            onDismiss={() => setConnection({ ...connection, apiKey: null })}
          />
        )}
        {connection && (
          <div className="ws-snippet">
            <p>
              Point an MCP client at your Amethyst API host with these headers. For the TypeScript SDK, pass
              the same values as <code>agentId</code>, <code>apiKey</code>, and <code>tenantId</code>.
            </p>
            <pre>{mcpConfigSnippet(connection.agentId, connection.tenantId)}</pre>
          </div>
        )}
      </details>

      <p className="ws-status" role="status">
        {status}
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}
