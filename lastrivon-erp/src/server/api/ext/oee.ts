import { posInt } from "@/lib/api";
import type { RoutePermission } from "@/server/api/rbac";
import type { ApiExtension } from "./types";
import {
  addNationalHolidays, closeDowntime, createDowntime, createHoliday, createMachineLog, createShift, deleteDowntime, deleteHoliday,
  deleteMachineLog, deleteShift, getDowntime, getMachineLog, getShift, listDowntime, listHolidays, listMachineLogs, listShifts,
  machineLogDefaults, oeeReportResponse, setMachineWorkCenter, updateDowntime, updateHoliday, updateMachineLog, updateShift,
} from "../oee";

/*
 * Shifts, holidays and OEE (module "oee"; pages /shifts, /oee); downtime and machine logs use module
 * "downtime" (pages /downtime, /downtime/logs) so operators can capture them. Models Shift, Holiday,
 * MachineDowntime, MachineLog.
 *
 *   GET    /shifts                 list                        oee read
 *   GET    /shifts/:id             detail                      oee read
 *   POST   /shifts                 create                      oee write
 *   PUT    /shifts/:id             update / deactivate         oee write
 *   DELETE /shifts/:id             delete an unused shift      oee write
 *   GET    /holidays?year=         list                        oee read
 *   POST   /holidays               add                         oee write
 *   POST   /holidays/national      add fixed national holidays oee write   { year }
 *   PUT    /holidays/:id           update                      oee write
 *   DELETE /holidays/:id           delete                      oee write
 *   GET    /downtime?from=&to=&days=&machineId=&workCenterId=&category=&planned=&open=1   downtime read
 *   GET    /downtime/:id                                       downtime read
 *   POST   /downtime               log a stoppage              downtime write
 *   POST   /downtime/:id/close     machine running again       downtime write   { endAt?, minutes?, actionTaken }
 *   PUT    /downtime/:id           correct / reopen            downtime write
 *   DELETE /downtime/:id                                       downtime write
 *   GET    /machine-logs?from=&to=&machineId=&workCenterId=&shiftId=&operatorId=&jobcardId=   downtime read
 *   GET    /machine-logs/defaults?date=&shiftId=&machineId=&workCenterId=&operationId=&jobcardId=&excludeId=
 *   GET    /machine-logs/:id                                   downtime read
 *   POST   /machine-logs           log production for a shift  downtime write
 *   PUT    /machine-logs/:id                                   downtime write
 *   DELETE /machine-logs/:id                                   downtime write
 *   GET    /oee?from=&to=&machineId=&workCenterId=&shiftId=    OEE report   oee read
 *   POST   /machines/:id/work-center  assign a work centre     machines write   { workCenterId | null }
 * Row rule (downtime module): operators change only their own entries, within 24 hours (server/api/oee.ts).
 * Row scope: machine-logs list / read / update / delete apply machineLogWhereForUser: the list leaves
 * other logs out, and reading, changing or deleting one outside the scope is a 404.
 */

const OEE_READ: RoutePermission = { kind: "module", module: "oee", action: "read" };
const OEE_WRITE: RoutePermission = { kind: "module", module: "oee", action: "write" };
const DT_READ: RoutePermission = { kind: "module", module: "downtime", action: "read" };
const DT_WRITE: RoutePermission = { kind: "module", module: "downtime", action: "write" };
const MACHINES_WRITE: RoutePermission = { kind: "module", module: "machines", action: "write" };

const isId = (v: string | undefined) => posInt(v) !== null;

/** CRUD shape shared by every resource here: list + create at /x, read / update / delete at /x/:id. */
function crud(method: string, s: string[], read: RoutePermission, write: RoutePermission): RoutePermission | undefined {
  const [, b] = s;
  if (s.length === 1) return method === "GET" ? read : method === "POST" ? write : undefined;
  if (s.length === 2 && isId(b)) return method === "GET" ? read : method === "PUT" || method === "DELETE" ? write : undefined;
  return undefined;
}

export const oeeExt: ApiExtension = {
  name: "oee",

  permission(method, s) {
    const [a, b, c] = s;
    switch (a) {
      case "shifts":
        return crud(method, s, OEE_READ, OEE_WRITE);
      case "holidays":
        if (method === "POST" && s.length === 2 && b === "national") return OEE_WRITE;
        if (method === "GET" && s.length === 2) return undefined; // holidays are listed, not read one by one
        return crud(method, s, OEE_READ, OEE_WRITE);
      case "downtime":
        if (method === "POST" && s.length === 3 && isId(b) && c === "close") return DT_WRITE;
        return crud(method, s, DT_READ, DT_WRITE);
      case "machine-logs":
        if (method === "GET" && s.length === 2 && b === "defaults") return DT_READ;
        return crud(method, s, DT_READ, DT_WRITE);
      case "oee":
        return method === "GET" && s.length === 1 ? OEE_READ : undefined;
      case "machines":
        return method === "POST" && s.length === 3 && isId(b) && c === "work-center" ? MACHINES_WRITE : undefined;
      default:
        return undefined;
    }
  },

  async get(req, s, user) {
    const [a, b] = s;
    const sp = req.nextUrl.searchParams;
    if (a === "shifts") {
      if (s.length === 1) return listShifts();
      if (s.length === 2 && isId(b)) return getShift(b);
    }
    if (a === "holidays" && s.length === 1) return listHolidays(sp);
    if (a === "downtime") {
      if (s.length === 1) return listDowntime(sp);
      if (s.length === 2 && isId(b)) return getDowntime(b);
    }
    if (a === "machine-logs") {
      if (s.length === 1) return listMachineLogs(sp, user);
      if (s.length === 2 && b === "defaults") return machineLogDefaults(sp);
      if (s.length === 2 && isId(b)) return getMachineLog(b, user);
    }
    if (a === "oee" && s.length === 1) return oeeReportResponse(sp);
    return null;
  },

  async post(_req, s, body, user) {
    const [a, b, c] = s;
    if (a === "shifts" && s.length === 1) return createShift(body, user);
    if (a === "holidays") {
      if (s.length === 1) return createHoliday(body, user);
      if (s.length === 2 && b === "national") return addNationalHolidays(body, user);
    }
    if (a === "downtime") {
      if (s.length === 1) return createDowntime(body, user);
      if (s.length === 3 && isId(b) && c === "close") return closeDowntime(b, body, user);
    }
    if (a === "machine-logs" && s.length === 1) return createMachineLog(body, user);
    if (a === "machines" && s.length === 3 && isId(b) && c === "work-center") return setMachineWorkCenter(b, body, user);
    return null;
  },

  async put(_req, s, body, user) {
    const [a, b] = s;
    if (s.length !== 2 || !isId(b)) return null;
    if (a === "shifts") return updateShift(b, body, user);
    if (a === "holidays") return updateHoliday(b, body, user);
    if (a === "downtime") return updateDowntime(b, body, user);
    if (a === "machine-logs") return updateMachineLog(b, body, user);
    return null;
  },

  async del(_req, s, user) {
    const [a, b] = s;
    if (s.length !== 2 || !isId(b)) return null;
    if (a === "shifts") return deleteShift(b, user);
    if (a === "holidays") return deleteHoliday(b, user);
    if (a === "downtime") return deleteDowntime(b, user);
    if (a === "machine-logs") return deleteMachineLog(b, user);
    return null;
  },
};
