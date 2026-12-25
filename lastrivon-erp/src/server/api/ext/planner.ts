import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import { HttpError, errorResponse, ok, posInt } from "@/lib/api";
import { commitSchedule, parsePreviewInput, planOperation, plannerLoad, scheduleJobcards } from "@/server/api/planner";

const READ: RoutePermission = { kind: "module", module: "production-planning", action: "read" };
const WRITE: RoutePermission = { kind: "module", module: "production-planning", action: "write" };

const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;

/**
 * Round 3 · A7 productionPlanner: finite-capacity planner (module "production-planning"; page
 * /scheduling/planner). Writing a schedule also needs the jobcard write scope (checked per jobcard).
 *
 *   POST /planner/preview                {jobcardIds?, from?, horizonDays?}  proposals, no writes (read)
 *   POST /planner/commit                 {from, proposals: [{operationId, plannedStart, plannedEnd, resourceKey?}], replan?, previewedAt?} (write)
 *   PUT  /jobcard-operations/:id/plan    {plannedStart, plannedEnd?, machineId?, reason?} | {clear: true} (write)
 *   GET  /planner/load?from=&to=         hours booked vs available per machine / work centre and day (read)
 */
export const plannerExt: ApiExtension = {
  name: "planner",

  permission(method, s) {
    const [a, b, c] = s;
    if (a === "planner" && s.length === 2) {
      if (b === "preview") return method === "POST" ? READ : undefined;
      if (b === "commit") return method === "POST" ? WRITE : undefined;
      if (b === "load") return method === "GET" ? READ : undefined;
      return undefined;
    }
    if (a === "jobcard-operations" && s.length === 3 && isId(b) && c === "plan") return method === "PUT" ? WRITE : undefined;
    return undefined;
  },

  async get(req, s, user) {
    if (s[0] !== "planner" || s[1] !== "load" || s.length !== 2) return null;
    try {
      const sp = req.nextUrl.searchParams;
      const daysRaw = Number(sp.get("days"));
      return ok(await plannerLoad(user, {
        from: sp.get("from") || null,
        to: sp.get("to") || null,
        days: Number.isInteger(daysRaw) && daysRaw > 0 ? daysRaw : null,
      }));
    } catch (error) {
      return errorResponse(error);
    }
  },

  async post(_req, s, body, user) {
    if (s[0] !== "planner" || s.length !== 2) return null;
    try {
      if (s[1] === "preview") return ok(await scheduleJobcards(parsePreviewInput(body), { user }));
      if (s[1] === "commit") return await commitSchedule(body, user);
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async put(_req, s, body, user) {
    const [a, b, c] = s;
    if (a !== "jobcard-operations" || s.length !== 3 || !isId(b) || c !== "plan") return null;
    try {
      const id = posInt(b);
      if (!id) throw new HttpError("Invalid operation id", 400);
      return await planOperation(id, body, user);
    } catch (error) {
      return errorResponse(error);
    }
  },

  del: async () => null,
};
