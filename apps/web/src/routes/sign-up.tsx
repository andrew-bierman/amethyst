import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { safeReturnTo } from "../features/auth/input";
import { signUpFn } from "../functions/human-auth.functions";

export const Route = createFileRoute("/sign-up")({
  validateSearch: (search: Record<string, unknown>) => ({ returnTo: safeReturnTo(search.returnTo) }),
  component: SignUp,
});

function SignUp() {
  const { returnTo } = Route.useSearch();
  const signUp = useServerFn(signUpFn);
  const [error, setError] = useState("");
  const [submittedEmail, setSubmittedEmail] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <main id="main" className="auth-page">
      <section className="auth-card" aria-labelledby="sign-up-title">
        <Link className="brand-link" to="/">
          ◆ Amethyst
        </Link>
        <p className="eyebrow">Private beta</p>
        <h1 id="sign-up-title">Create your account</h1>
        {submittedEmail ? (
          <div className="notice" role="status">
            <h2>Check your inbox</h2>
            <p>
              We sent a verification link to <strong>{submittedEmail}</strong>.
            </p>
            <p className="muted">
              Registration is limited to invited collaborators and approved beta owners.
            </p>
          </div>
        ) : (
          <>
            <p className="muted">Use the email that received your organization invitation.</p>
            <form
              className="auth-form"
              onSubmit={async (event) => {
                event.preventDefault();
                setError("");
                setBusy(true);
                const form = new FormData(event.currentTarget);
                const email = String(form.get("email") ?? "");
                try {
                  await signUp({
                    data: {
                      name: String(form.get("name") ?? ""),
                      email,
                      password: String(form.get("password") ?? ""),
                      returnTo,
                    },
                  });
                  setSubmittedEmail(email);
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : "Unable to create the account.");
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label htmlFor="name">Name</label>
              <input id="name" name="name" autoComplete="name" required maxLength={100} />
              <label htmlFor="email">Email</label>
              <input id="email" name="email" type="email" autoComplete="email" required maxLength={254} />
              <label htmlFor="password">Password</label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                maxLength={128}
                aria-describedby="password-help"
              />
              <p id="password-help" className="field-help">
                Use at least eight characters.
              </p>
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <button type="submit" disabled={busy}>
                {busy ? "Creating account…" : "Create account"}
              </button>
            </form>
          </>
        )}
        <p className="auth-switch">
          Already verified?{" "}
          <Link to="/sign-in" search={{ returnTo }}>
            Sign in
          </Link>
        </p>
      </section>
    </main>
  );
}
