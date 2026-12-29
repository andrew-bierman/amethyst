import { type ErrorComponentProps, Link, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { describeRouteError, type RouteErrorAction } from "./route-error";

const SECONDARY_ACTIONS: readonly RouteErrorAction[] = ["retry", "home", "sign-in"];

export function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const [retrying, setRetrying] = useState(false);
  const { title, body, primaryAction } = describeRouteError(error);

  // Move focus off the control that led here, and again if a retry fails with a new error.
  useEffect(() => {
    heading.current?.focus();
  }, [error]);

  const retry = async () => {
    setRetrying(true);
    try {
      // Invalidating reruns a failed loader; reset clears an error thrown while rendering.
      await router.invalidate();
    } finally {
      setRetrying(false);
      reset();
    }
  };

  const renderAction = (action: RouteErrorAction, primary: boolean) => {
    const linkClass = primary ? "button-link" : undefined;
    switch (action) {
      case "retry":
        return (
          <button
            key={action}
            type="button"
            className={primary ? "primary-button" : "quiet"}
            disabled={retrying}
            onClick={() => void retry()}
          >
            {retrying ? "Trying again…" : "Try again"}
          </button>
        );
      case "home":
        return (
          <Link key={action} className={linkClass} to="/">
            Open a new invitation
          </Link>
        );
      case "sign-in":
        return (
          <Link key={action} className={linkClass} to="/sign-in" search={{ returnTo: "/organizations" }}>
            Sign in
          </Link>
        );
      case "organizations":
        return (
          <Link key={action} className={linkClass} to="/organizations">
            Choose an organization
          </Link>
        );
    }
  };

  return (
    <main id="main" className="welcome">
      <p className="eyebrow">Amethyst private beta</p>
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      <p className="lede" role="alert">
        {body}
      </p>
      <div className="top-actions">{renderAction(primaryAction, true)}</div>
      <nav className="welcome-auth" aria-label="Other options">
        {SECONDARY_ACTIONS.filter((action) => action !== primaryAction).map((action) =>
          renderAction(action, false),
        )}
      </nav>
    </main>
  );
}
