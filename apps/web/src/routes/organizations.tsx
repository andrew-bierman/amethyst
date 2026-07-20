import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import {
  createOrganizationFn,
  humanSignOutFn,
  inviteOrganizationMemberFn,
  loadHumanAuthFn,
  setActiveOrganizationFn,
} from "../functions/human-auth.functions";

interface AuthState {
  session: {
    user?: { name?: string; email?: string };
    session?: { activeOrganizationId?: string | null };
  };
  organizations: Array<{ id: string; name: string; slug: string }>;
}

export const Route = createFileRoute("/organizations")({
  loader: async () => {
    const state = (await loadHumanAuthFn()) as AuthState | { session: null; organizations: [] };
    if (!state.session) throw redirect({ to: "/sign-in", search: { returnTo: "/organizations" } });
    return state;
  },
  component: Organizations,
});

function Organizations() {
  const initial = Route.useLoaderData();
  const createOrganization = useServerFn(createOrganizationFn);
  const setActive = useServerFn(setActiveOrganizationFn);
  const signOut = useServerFn(humanSignOutFn);
  const inviteMember = useServerFn(inviteOrganizationMemberFn);
  const navigate = useNavigate();
  const [organizations, setOrganizations] = useState(initial.organizations);
  const [activeId, setActiveId] = useState(initial.session.session?.activeOrganizationId ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <main id="main" className="org-page">
      <header className="org-header">
        <Link className="brand-link" to="/">
          ◆ Amethyst
        </Link>
        <button
          className="quiet"
          type="button"
          onClick={async () => {
            await signOut();
            await navigate({ to: "/sign-in", search: { returnTo: "/organizations" } });
          }}
        >
          Sign out
        </button>
      </header>
      <section className="org-panel" aria-labelledby="organization-title">
        <p className="eyebrow">Human collaboration</p>
        <h1 id="organization-title">Choose your organization</h1>
        <p className="muted">Signed in as {initial.session.user?.email ?? "an Amethyst collaborator"}.</p>
        {organizations.length > 0 ? (
          <fieldset className="organization-list">
            <legend>Your organizations</legend>
            {organizations.map((organization) => (
              <label
                key={organization.id}
                className={activeId === organization.id ? "organization active" : "organization"}
              >
                <input
                  type="radio"
                  name="activeOrganization"
                  value={organization.id}
                  checked={activeId === organization.id}
                  onChange={async () => {
                    setError("");
                    setBusy(true);
                    try {
                      await setActive({ data: { organizationId: organization.id } });
                      setActiveId(organization.id);
                    } catch (cause) {
                      setError(cause instanceof Error ? cause.message : "Unable to change organization.");
                    } finally {
                      setBusy(false);
                    }
                  }}
                />
                <span>
                  <strong>{organization.name}</strong>
                  <small>{organization.slug}</small>
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          <div className="notice">
            <h2>No organization yet</h2>
            <p>
              Approved beta owners can create one. Invited collaborators should accept the link in their
              invitation email.
            </p>
          </div>
        )}

        <details className="create-organization">
          <summary>Create a beta organization</summary>
          <form
            className="auth-form"
            onSubmit={async (event) => {
              event.preventDefault();
              setError("");
              setBusy(true);
              const form = new FormData(event.currentTarget);
              try {
                const created = (await createOrganization({
                  data: { name: String(form.get("name") ?? ""), slug: String(form.get("slug") ?? "") },
                })) as { id: string; name: string; slug: string };
                setOrganizations((current) => [...current, created]);
                setActiveId(created.id);
                event.currentTarget.reset();
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "Unable to create an organization.");
              } finally {
                setBusy(false);
              }
            }}
          >
            <label htmlFor="organization-name">Workspace name</label>
            <input id="organization-name" name="name" required maxLength={100} />
            <label htmlFor="organization-slug">Workspace slug</label>
            <input
              id="organization-slug"
              name="slug"
              required
              maxLength={64}
              pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
              aria-describedby="slug-help"
            />
            <p id="slug-help" className="field-help">
              Lowercase letters, numbers, and hyphens.
            </p>
            <button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Create organization"}
            </button>
          </form>
        </details>
        {activeId && (
          <details className="create-organization">
            <summary>Invite a collaborator</summary>
            <form
              className="auth-form"
              onSubmit={async (event) => {
                event.preventDefault();
                setError("");
                setBusy(true);
                const form = new FormData(event.currentTarget);
                try {
                  await inviteMember({
                    data: { organizationId: activeId, email: String(form.get("email") ?? "") },
                  });
                  event.currentTarget.reset();
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : "Unable to send the invitation.");
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label htmlFor="invite-email">Collaborator email</label>
              <input
                id="invite-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                maxLength={254}
              />
              <button type="submit" disabled={busy}>
                {busy ? "Sending…" : "Send invitation"}
              </button>
            </form>
          </details>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {activeId && (
          <p className="notice" role="status">
            Active organization selected. Document access still requires a separate document invitation.
          </p>
        )}
      </section>
    </main>
  );
}
