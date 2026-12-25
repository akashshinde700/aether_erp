import { posInt } from "@/lib/api";
import type { RoutePermission } from "@/server/api/rbac";
import type { ApiExtension } from "./types";
import { getMachine } from "../machinesMaster";

/**
 * Round 3 · C7 machinesMaster: the machine master routes rbac.ts does not declare.
 *
 *   GET /machines/:id   master fields, live state and planner availability   machines read
 *   PUT /machines/:id   edit the master fields                               machines write
 *
 * PUT is only declared here: its handler stays the built-in path (route.ts → masters.ts
 * updateMaster "machines" → machinesMaster.ts updateMachine), so put() passes. GET /machines,
 * POST /machines, POST /machines/:id/retire | activate (rbac.ts) and POST /machines/:id/work-center
 * (ext/oee.ts) are untouched. Maintenance uses the round-2 downtime routes (POST /downtime,
 * POST /downtime/:id/close), which keep their own "downtime" module rule.
 */
const READ: RoutePermission = { kind: "module", module: "machines", action: "read" };
const WRITE: RoutePermission = { kind: "module", module: "machines", action: "write" };

const isMachineRecord = (s: string[]) => s.length === 2 && s[0] === "machines" && posInt(s[1]) !== null;

export const machinesMasterExt: ApiExtension = {
  name: "machinesMaster",

  permission(method, s) {
    if (!isMachineRecord(s)) return undefined;
    if (method === "GET") return READ;
    if (method === "PUT") return WRITE;
    return undefined;
  },

  async get(_req, s) {
    if (!isMachineRecord(s)) return null;
    return getMachine(s[1]);
  },

  post: async () => null,
  put: async () => null,
  del: async () => null,
};
