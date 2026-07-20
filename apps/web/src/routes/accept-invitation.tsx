import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { acceptOrganizationInvitationFn } from "../functions/human-auth.functions";

export const Route = createFileRoute("/accept-invitation")({
  validateSearch: (search: Record<string, unknown>) => ({
    id: typeof search.id === "string" ? search.id : "",
  }),
  component: AcceptInvitation,
});

function AcceptInvitation() {
  const { id } = Route.useSearch();
  const accept = useServerFn(acceptOrganizationInvitationFn);
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const returnTo = `/accept-invitation?id=${encodeURIComponent(id)}`;

  return (
    <main id="main" className="auth-page">
      <section className="auth-card" aria-labelledby="invitation-title">
        <Link className="brand-link" to="/">
          ◆ Amethyst
        </Link>
        <p className="eyebrow">Organization invitation</p>
        <h1 id="invitation-title">Join your collaborators</h1>
        <p className="muted">Sign in with the invited email, then accept this organization invitation.</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button
          className="primary-button"
          type="button"
          disabled={!id || busy}
          onClick={async () => {
            setError("");
            setBusy(true);
            try {
              await accept({ data: { invitationId: id } });
              await navigate({ to: "/organizations" });
            } catch {
              setError("Sign in with the invited email, or request a new invitation if this one expired.");
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Accepting…" : "Accept invitation"}
        </button>
        <p className="auth-switch">
          <Link to="/sign-in" search={{ returnTo }}>
            Sign in first
          </Link>{" "}
          ·{" "}
          <Link to="/sign-up" search={{ returnTo }}>
            Create invited account
          </Link>
        </p>
      </section>
    </main>
  );
}
