import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { safeReturnTo } from "../features/auth/input";
import { verifyEmailFn } from "../functions/human-auth.functions";

export const Route = createFileRoute("/verify-email")({
  validateSearch: (search: Record<string, unknown>) => ({
    token: typeof search.token === "string" ? search.token : "",
    returnTo: safeReturnTo(search.returnTo),
  }),
  component: VerifyEmail,
});

function VerifyEmail() {
  const { token, returnTo } = Route.useSearch();
  const verify = useServerFn(verifyEmailFn);
  const [state, setState] = useState<"ready" | "busy" | "verified" | "error">(token ? "ready" : "error");

  return (
    <main id="main" className="auth-page">
      <section className="auth-card" aria-labelledby="verify-title">
        <Link className="brand-link" to="/">
          ◆ Amethyst
        </Link>
        <p className="eyebrow">Email verification</p>
        <h1 id="verify-title">Confirm your email</h1>
        {state === "verified" ? (
          <div className="notice" role="status">
            <p>Your email is verified. You can now sign in.</p>
            <Link className="button-link" to="/sign-in" search={{ returnTo }}>
              Continue to sign in
            </Link>
          </div>
        ) : (
          <>
            <p className="muted">Confirm this address before joining an Amethyst organization.</p>
            {state === "error" && (
              <p className="error" role="alert">
                This verification link is invalid or expired.
              </p>
            )}
            <button
              className="primary-button"
              type="button"
              disabled={!token || state === "busy"}
              onClick={async () => {
                setState("busy");
                try {
                  await verify({ data: { token } });
                  setState("verified");
                } catch {
                  setState("error");
                }
              }}
            >
              {state === "busy" ? "Verifying…" : "Verify email"}
            </button>
          </>
        )}
      </section>
    </main>
  );
}
