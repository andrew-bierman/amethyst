import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { exchangeInviteFn } from "../functions/amethyst.functions";

export const Route = createFileRoute("/")({ component: Welcome });

function Welcome() {
  const exchange = useServerFn(exchangeInviteFn);
  const navigate = useNavigate();
  const [error, setError] = useState("");
  return (
    <main id="main" className="welcome">
      <p className="eyebrow">Amethyst private beta</p>
      <h1>
        One planning document.
        <br />
        Humans and agents together.
      </h1>
      <p className="lede">Open a document invitation to collaborate in portable Markdown.</p>
      <nav className="welcome-auth" aria-label="Account">
        <Link to="/sign-in" search={{ returnTo: "/organizations" }}>
          Sign in
        </Link>
        <Link to="/sign-up" search={{ returnTo: "/organizations" }}>
          Create invited account
        </Link>
      </nav>
      <form
        className="invite"
        onSubmit={async (event) => {
          event.preventDefault();
          setError("");
          const inviteToken = String(new FormData(event.currentTarget).get("inviteToken") ?? "");
          try {
            const session = await exchange({ data: { inviteToken } });
            await navigate({ to: "/documents/$docId", params: { docId: session.docId } });
          } catch {
            setError("That invitation is invalid, expired, or already used.");
          }
        }}
      >
        <label htmlFor="inviteToken">Invitation token</label>
        <div className="invite-row">
          <input id="inviteToken" name="inviteToken" autoComplete="off" required />
          <button type="submit">Open document</button>
        </div>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </form>
    </main>
  );
}
