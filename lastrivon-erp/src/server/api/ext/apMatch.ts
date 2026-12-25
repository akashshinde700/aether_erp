import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import { HttpError, ok, posInt } from "@/lib/api";
import { billMatch, billableLinesApi, threeWayMatchApi } from "@/server/api/apMatch";

const VB_READ: RoutePermission = { kind: "module", module: "vendor-bills", action: "read" };
const REPORTS_READ: RoutePermission = { kind: "module", module: "reports", action: "read" };

const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;
function requireId(v: string | undefined, label: string): number {
  const id = posInt(v);
  if (!id) throw new HttpError(`Invalid ${label} id`, 400);
  return id;
}

/**
 * Round 3 · B3 apMatch. Vendor-bill create / post / cancel stay on their built-in routes (createDoc
 * "vendor-bills", runAction) and delegate to src/server/api/apMatch.ts; post takes an optional
 * `matchOverrideReason` (manager or APPROVE_PO holder, checked DB-fresh in the handler).
 *
 *  GET /reports/three-way-match?from&to&partyId&open=1   PO ↔ GRN ↔ bill register (reports read)
 *  GET /vendor-bills/billable-lines?partyId=|grnId=       GRN lines still open for line matching (vendor-bills read)
 *  GET /vendor-bills/:id/match                            the bill's three-way match and override (vendor-bills read)
 */
export const apMatchExt: ApiExtension = {
  name: "apMatch",

  permission(method, s) {
    if (method !== "GET") return undefined;
    const [a, b, c] = s;
    if (a === "reports" && b === "three-way-match" && s.length === 2) return REPORTS_READ;
    if (a !== "vendor-bills") return undefined;
    if (b === "billable-lines" && s.length === 2) return VB_READ;
    if (isId(b) && c === "match" && s.length === 3) return VB_READ;
    return undefined;
  },

  async get(req, s, user) {
    const [a, b, c] = s;
    if (a === "reports" && b === "three-way-match" && s.length === 2) return threeWayMatchApi(req.nextUrl.searchParams);
    if (a !== "vendor-bills") return null;
    if (b === "billable-lines" && s.length === 2) return billableLinesApi(req.nextUrl.searchParams);
    if (isId(b) && c === "match" && s.length === 3) return ok(await billMatch(requireId(b, "vendor bill"), user));
    return null;
  },

  post: async () => null,
  put: async () => null,
  del: async () => null,
};
