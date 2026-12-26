import { posInt } from "@/lib/api";
import type { RoutePermission } from "@/server/api/rbac";
import type { ApiExtension } from "./types";
import { deleteCategory, deleteUom } from "../itemMasters";
import { registerResponse } from "../registers";
import { consumptionReportResponse } from "../storeConsumption";

/**
 * Round 6 · masters: route rules of the UOM and item-category masters (itemMasters.ts) and the
 * round-6 registers (registers.ts, storeConsumption.ts).
 *
 *   GET    /uoms, /item-categories              items read
 *   POST   /uoms, /item-categories              items write   (handler: masters.ts createMaster)
 *   PUT    /uoms/:id, /item-categories/:id      items write   (handler: masters.ts updateMaster)
 *   DELETE /uoms/:id, /item-categories/:id      items write   (handler: here — only unused records)
 *   GET    /registers/sales?from&to&group=customer|item|salesperson|month|hsn[&format=csv]   reports read
 *   GET    /registers/purchase?from&to&group=vendor|item|hsn|month[&format=csv]             reports read
 *   GET    /registers/consumption?from&to&departmentId[&format=csv]                         reports read
 *
 * GET / POST / PUT of the masters only declare the rule and pass (null), so the built-in list /
 * create / update handlers in masters.ts serve them.
 */
const READ: RoutePermission = { kind: "module", module: "items", action: "read" };
const WRITE: RoutePermission = { kind: "module", module: "items", action: "write" };
const REPORTS: RoutePermission = { kind: "module", module: "reports", action: "read" };
const RESOURCES = new Set(["uoms", "item-categories"]);
const REGISTERS = new Set(["sales", "purchase", "consumption"]);

export const itemMastersExt: ApiExtension = {
  name: "itemMasters",

  permission(method, s) {
    const [a, b, c] = s;
    if (a === "registers") return b && REGISTERS.has(b) && c === undefined && method === "GET" ? REPORTS : undefined;
    if (!a || !RESOURCES.has(a) || c !== undefined) return undefined;
    if (!b) {
      if (method === "GET") return READ;
      if (method === "POST") return WRITE;
      return undefined;
    }
    if (posInt(b) === null) return undefined;
    if (method === "PUT" || method === "DELETE") return WRITE;
    return undefined;
  },

  async get(req, s) {
    const [a, b, c] = s;
    if (a !== "registers" || c !== undefined) return null;
    const sp = req.nextUrl.searchParams;
    if (b === "sales" || b === "purchase") return registerResponse(b, sp);
    if (b === "consumption") return consumptionReportResponse(sp);
    return null;
  },

  async del(_req, s, user) {
    const [a, b, c] = s;
    if (!b || c !== undefined) return null;
    if (a === "uoms") return deleteUom(b, user);
    if (a === "item-categories") return deleteCategory(b, user);
    return null;
  },
};
