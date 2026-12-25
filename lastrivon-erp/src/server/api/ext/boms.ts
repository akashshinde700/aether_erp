import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import { HttpError, posInt } from "@/lib/api";
import { bomAction, bomRevisions, createBom, getBom, getBomCost, getBomPlan, stockFor, updateBom, whereUsed } from "@/server/api/boms";

const READ: RoutePermission = { kind: "module", module: "boms", action: "read" };
const WRITE: RoutePermission = { kind: "module", module: "boms", action: "write" };
// Stock positions are stock data: the BOM screens only show Q-Avail to roles that can read stock.
const STOCK_READ: RoutePermission = { kind: "module", module: "stock", action: "read" };
// Master-data actions and the lifecycle steps a BOM author takes.
const WRITE_ACTIONS = new Set(["activate", "deactivate", "copy", "submit", "revise"]);
// Review decisions: boms read at route level; the handler checks the APPROVE_BOM grant DB-fresh
// (reject also lets the submitter withdraw their own submission).
const REVIEW_ACTIONS = new Set(["approve", "reject"]);
const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;

function requireId(v: string | undefined, label = "BOM"): number {
  const id = posInt(v);
  if (!id) throw new HttpError(`Invalid ${label} id`, 400);
  return id;
}

/**
 * Bill of materials: create/update with revisions, activate/deactivate/copy, the round-3 lifecycle
 * (submit → approve | reject, revise), cost roll-up, production planner and where-used.
 * GET /boms (list) and GET /boms/:id/explosion stay with the built-in handlers.
 */
export const bomsExt: ApiExtension = {
  name: "boms",

  permission(method, s) {
    const [a, b, c] = s;
    if (a !== "boms") return undefined;
    if (method === "POST") {
      if (s.length === 1) return WRITE;
      if (s.length === 3 && isId(b) && WRITE_ACTIONS.has(c ?? "")) return WRITE;
      if (s.length === 3 && isId(b) && REVIEW_ACTIONS.has(c ?? "")) return READ;
      return undefined;
    }
    if (method === "PUT") return s.length === 2 && isId(b) ? WRITE : undefined;
    if (method === "GET") {
      if (s.length === 2 && b === "stock") return STOCK_READ;
      if (s.length === 3 && b === "where-used" && isId(c)) return READ;
      if (s.length === 2 && isId(b)) return READ;
      if (s.length === 3 && isId(b) && (c === "plan" || c === "cost" || c === "revisions")) return READ;
    }
    return undefined;
  },

  async get(req, s, user) {
    const [a, b, c] = s;
    if (a !== "boms") return null;
    if (s.length === 2 && b === "stock") return stockFor(req.nextUrl.searchParams.get("itemIds"));
    if (s.length === 3 && b === "where-used" && isId(c)) return whereUsed(requireId(c, "item"));
    if (s.length === 2 && isId(b)) return getBom(requireId(b), user);
    if (s.length === 3 && isId(b) && c === "plan") return getBomPlan(requireId(b), req.nextUrl.searchParams.get("qty"), user);
    if (s.length === 3 && isId(b) && c === "cost") return getBomCost(requireId(b));
    if (s.length === 3 && isId(b) && c === "revisions") return bomRevisions(requireId(b));
    return null;
  },

  async post(_req, s, body, user) {
    const [a, b, c] = s;
    if (a !== "boms") return null;
    if (s.length === 1) return createBom(body, user);
    if (s.length === 3 && isId(b) && (WRITE_ACTIONS.has(c ?? "") || REVIEW_ACTIONS.has(c ?? ""))) return bomAction(requireId(b), c, body, user);
    return null;
  },

  async put(_req, s, body, user) {
    const [a, b] = s;
    if (a !== "boms" || s.length !== 2 || !isId(b)) return null;
    return updateBom(requireId(b), body, user);
  },
};
