import type { NextRequest } from "next/server";
import type { SessionUser } from "@/lib/auth";
import type { HttpMethod, RoutePermission } from "@/server/api/rbac";

/**
 * A self-contained API module. The catch-all router (src/app/api/[...path]/route.ts)
 * asks every extension, in registry order (ext/index.ts), before its built-in handlers.
 *
 *  - permission(): the RBAC rule for a route this extension serves, using the same
 *    RoutePermission shapes as rbac.ts. Return undefined for routes it does not own
 *    (the central rules in rbac.ts then apply). Deny-by-default still holds: a route
 *    that nobody declares is a 404 before any handler runs.
 *  - get / post / put / del: return a Response for a route this extension serves,
 *    or null to let the next extension / the built-in handlers take it.
 *  - postRaw: like post, but runs before the JSON body is read (multipart uploads).
 *    It must return null WITHOUT reading the body for routes it does not serve.
 *
 * Handlers run only after the permission check passed; they must still apply their own
 * row-level checks (ownership, scoping, status). Do not import values from rbac.ts here
 * (rbac.ts imports this registry); use can() from @/lib/permissions instead.
 */
export type ApiExtension = {
  name: string;
  permission?: (method: HttpMethod, segments: string[]) => RoutePermission | undefined;
  get?: (req: NextRequest, segments: string[], user: SessionUser) => Promise<Response | null>;
  postRaw?: (req: NextRequest, segments: string[], user: SessionUser) => Promise<Response | null>;
  post?: (req: NextRequest, segments: string[], body: Record<string, unknown>, user: SessionUser) => Promise<Response | null>;
  put?: (req: NextRequest, segments: string[], body: Record<string, unknown>, user: SessionUser) => Promise<Response | null>;
  del?: (req: NextRequest, segments: string[], user: SessionUser) => Promise<Response | null>;
};
