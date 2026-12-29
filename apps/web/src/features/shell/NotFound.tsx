import { Link } from "@tanstack/react-router";

export function NotFound() {
  return (
    <main id="main" className="welcome">
      <p className="eyebrow">Amethyst private beta</p>
      <h1>Page not found</h1>
      <p className="lede">There is nothing at this address. Check the link, or start from your invitation.</p>
      <div className="top-actions">
        <Link className="button-link" to="/">
          Go to the home page
        </Link>
      </div>
    </main>
  );
}
