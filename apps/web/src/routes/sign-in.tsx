import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { signInFn } from "../functions/human-auth.functions";

function safeReturnTo(value: unknown): string {
  return typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\\")
    ? value
    : "/organizations";
}

export const Route = createFileRoute("/sign-in")({
  validateSearch: (search: Record<string, unknown>) => ({ returnTo: safeReturnTo(search.returnTo) }),
  component: SignIn,
});

function SignIn() {
  const { returnTo } = Route.useSearch();
  const signIn = useServerFn(signInFn);
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <main id="main" className="auth-page">
      <section className="auth-card" aria-labelledby="sign-in-title">
        <Link className="brand-link" to="/">
          ◆ Amethyst
        </Link>
        <p className="eyebrow">Private beta</p>
        <h1 id="sign-in-title">Welcome back</h1>
        <p className="muted">Sign in to choose your organization and continue collaborating.</p>
        <form
          className="auth-form"
          onSubmit={async (event) => {
            event.preventDefault();
            setError("");
            setBusy(true);
            const form = new FormData(event.currentTarget);
            try {
              await signIn({
                data: {
                  email: String(form.get("email") ?? ""),
                  password: String(form.get("password") ?? ""),
                },
              });
              await navigate({ to: returnTo });
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : "Unable to sign in.");
            } finally {
              setBusy(false);
            }
          }}
        >
          <label htmlFor="email">Email</label>
          <input id="email" name="email" type="email" autoComplete="email" required maxLength={254} />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            minLength={8}
            maxLength={128}
          />
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
        <p className="auth-switch">
          Invited or joining the beta? <Link to="/sign-up">Create an account</Link>
        </p>
      </section>
    </main>
  );
}
