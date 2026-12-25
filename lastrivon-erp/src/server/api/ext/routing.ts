import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import { HttpError, errorResponse, ok, posInt } from "@/lib/api";
import {
  applyRouting,
  capacityQueryFrom,
  copyRouting,
  createWorkCenter,
  deleteWorkCenter,
  loadCapacity,
  loadRouting,
  loadRoutingSummaries,
  loadWorkCenter,
  loadWorkCenters,
  parseApplyInput,
  planJobcardOperations,
  previewApplyRouting,
  saveRouting,
  setWorkCenterMachines,
  updateWorkCenter,
} from "@/server/api/routing";

const READ: RoutePermission = { kind: "module", module: "routing", action: "read" };
// Applying / re-planning a routing also needs jobcards:write and the jobcard row scope (checked in the handlers).
const WRITE: RoutePermission = { kind: "module", module: "routing", action: "write" };

const isId = (v: string | undefined) => !!v && /^\d+$/.test(v) && posInt(v) !== null;

function idOf(v: string | undefined, label: string): number {
  const id = posInt(v);
  if (!id) throw new HttpError(`Invalid ${label} id`, 400);
  return id;
}

/** ?bomId= absent → auto-detect from the jobcard; "", "0" or "default" → the default route. */
function applyQuery(sp: URLSearchParams) {
  const bomRaw = sp.get("bomId");
  const mode = sp.get("mode");
  const schedule = sp.get("schedule");
  return parseApplyInput({
    sourceItemId: sp.get("sourceItemId") || undefined,
    bomId: bomRaw === null ? undefined : bomRaw === "" || bomRaw === "0" || bomRaw === "default" ? null : bomRaw,
    mode: mode || undefined,
    schedule: schedule === null || schedule === "" ? undefined : schedule,
  });
}

/**
 * Work centers, item routings and capacity planning (module "routing"; pages /work-centers,
 * /routings, /capacity). Models WorkCenter, RoutingOperation; JobcardOperation.workCenterId /
 * routingOperationId / plannedStart / plannedEnd.
 *
 *   GET    /work-centers                         list with machines, routing use and open load
 *   POST   /work-centers                         create
 *   GET    /work-centers/:id                     detail
 *   PUT    /work-centers/:id                     update (isActive false = deactivate)
 *   PUT    /work-centers/:id/machines            replace the machines of the work center
 *   DELETE /work-centers/:id                     delete an unused work center (409 when referenced)
 *   GET    /routings                             routable items with routing summary
 *   GET    /routings/:itemId?bomId=&batchQty=    routing with standard time and cost
 *   PUT    /routings/:itemId                     replace the operations ({ bomId?, operations: [...] })
 *   POST   /routings/:itemId/copy-from/:otherId  copy another item's routing ({ mode, sourceBomId?, targetBomId? })
 *   GET    /jobcards/:id/apply-routing           dry-run preview (?sourceItemId=&bomId=&mode=&schedule=)
 *   POST   /jobcards/:id/apply-routing           create the jobcard operations from the routing
 *   POST   /jobcards/:id/plan-operations         re-plan planned dates of the open operations
 *   GET    /capacity?from=&weeks=&departmentId=&onHold=1&workCenterId=&bucket=   load vs capacity
 */
export const routingExt: ApiExtension = {
  name: "routing",

  permission(method, s) {
    const [a, b, c, d] = s;
    if (a === "work-centers") {
      if (method === "GET") return s.length === 1 || (s.length === 2 && isId(b)) ? READ : undefined;
      if (method === "POST") return s.length === 1 ? WRITE : undefined;
      if (method === "PUT") return (s.length === 2 && isId(b)) || (s.length === 3 && isId(b) && c === "machines") ? WRITE : undefined;
      if (method === "DELETE") return s.length === 2 && isId(b) ? WRITE : undefined;
      return undefined;
    }
    if (a === "routings") {
      if (method === "GET") return s.length === 1 || (s.length === 2 && isId(b)) ? READ : undefined;
      if (method === "PUT") return s.length === 2 && isId(b) ? WRITE : undefined;
      if (method === "POST") return s.length === 4 && isId(b) && c === "copy-from" && isId(d) ? WRITE : undefined;
      return undefined;
    }
    if (a === "jobcards" && s.length === 3 && isId(b)) {
      if (c === "apply-routing") return method === "GET" ? READ : method === "POST" ? WRITE : undefined;
      if (c === "plan-operations") return method === "POST" ? WRITE : undefined;
      return undefined;
    }
    if (a === "capacity") return method === "GET" && s.length === 1 ? READ : undefined;
    return undefined;
  },

  async get(req, s, user) {
    const [a, b, c] = s;
    try {
      if (a === "work-centers") {
        if (s.length === 1) return ok(await loadWorkCenters());
        if (s.length === 2 && isId(b)) {
          const row = await loadWorkCenter(idOf(b, "work center"));
          if (!row) throw new HttpError("Work center not found", 404);
          return ok(row);
        }
        return null;
      }
      if (a === "routings") {
        if (s.length === 1) return ok(await loadRoutingSummaries());
        if (s.length === 2 && isId(b)) {
          const sp = req.nextUrl.searchParams;
          const batch = Number(sp.get("batchQty"));
          const detail = await loadRouting(idOf(b, "item"), {
            bomId: posInt(sp.get("bomId")),
            batchQty: Number.isFinite(batch) && batch > 0 ? batch : null,
          });
          if (!detail) throw new HttpError("Item not found", 404);
          return ok(detail);
        }
        return null;
      }
      if (a === "jobcards" && s.length === 3 && isId(b) && c === "apply-routing") {
        return ok(await previewApplyRouting(idOf(b, "jobcard"), applyQuery(req.nextUrl.searchParams), user));
      }
      if (a === "capacity" && s.length === 1) {
        return ok(await loadCapacity(user, capacityQueryFrom(req.nextUrl.searchParams)));
      }
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async post(_req, s, body, user) {
    const [a, b, c, d] = s;
    try {
      if (a === "work-centers" && s.length === 1) return await createWorkCenter(body, user);
      if (a === "routings" && s.length === 4 && isId(b) && c === "copy-from" && isId(d)) {
        return await copyRouting(idOf(b, "item"), idOf(d, "source item"), body, user);
      }
      if (a === "jobcards" && s.length === 3 && isId(b)) {
        if (c === "apply-routing") return await applyRouting(idOf(b, "jobcard"), body, user);
        if (c === "plan-operations") return await planJobcardOperations(idOf(b, "jobcard"), user);
      }
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async put(_req, s, body, user) {
    const [a, b, c] = s;
    try {
      if (a === "work-centers" && isId(b)) {
        if (s.length === 2) return await updateWorkCenter(idOf(b, "work center"), body, user);
        if (s.length === 3 && c === "machines") return await setWorkCenterMachines(idOf(b, "work center"), body, user);
      }
      if (a === "routings" && s.length === 2 && isId(b)) return await saveRouting(idOf(b, "item"), body, user);
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async del(_req, s, user) {
    const [a, b] = s;
    try {
      if (a === "work-centers" && s.length === 2 && isId(b)) return await deleteWorkCenter(idOf(b, "work center"), user);
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },
};
