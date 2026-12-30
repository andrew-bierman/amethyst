import { createRouter } from "@tanstack/react-router";
import { NotFound } from "./features/shell/NotFound";
import { RouteError } from "./features/shell/RouteError";
import { RoutePending } from "./features/shell/RoutePending";
import { routeTree } from "./routeTree.gen";

/** Fast loads skip the loading state instead of flashing it. */
const PENDING_DELAY_MS = 400;

export function getRouter() {
  return createRouter({
    routeTree,
    scrollRestoration: true,
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: NotFound,
    defaultPendingComponent: RoutePending,
    defaultPendingMs: PENDING_DELAY_MS,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
