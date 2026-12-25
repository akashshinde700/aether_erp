import type { ApiExtension } from "./types";
import { bad, posInt } from "@/lib/api";
import {
  createForecast, createMrpRun, deleteForecast, getMrpRun, listForecasts, listMrpRuns, mrpRunAction, updateForecast,
} from "../mrp";

const MODULE = "mrp";
const RUNS = "mrp-runs";
const FORECASTS = "mrp-forecasts";
const READ = { kind: "module", module: MODULE, action: "read" } as const;
const WRITE = { kind: "module", module: MODULE, action: "write" } as const;
const RUN_ACTIONS = new Set(["convert-purchase", "convert-make", "ignore", "reopen", "cancel"]);

/**
 * MRP runs: forecasts, demand, net requirements and planned purchase / make lines (module "mrp"; pages /mrp).
 * Models MrpForecast, MrpRun, MrpDemand, MrpLine.
 *
 *   GET  /mrp-runs                         list runs                     mrp read
 *   GET  /mrp-runs/:id                     run with demand and lines     mrp read
 *   POST /mrp-runs                         calculate a new run           mrp write
 *   POST /mrp-runs/:id/convert-purchase    lines → one draft requisition mrp write + requisitions write
 *   POST /mrp-runs/:id/convert-make        lines → draft jobcards        mrp write + jobcards write
 *   POST /mrp-runs/:id/ignore | reopen     line status                   mrp write
 *   POST /mrp-runs/:id/cancel              cancel the run                mrp write
 *   GET  /mrp-forecasts, POST /mrp-forecasts, PUT|DELETE /mrp-forecasts/:id   mrp read / write
 *
 * The second permission of the convert routes (requisitions / jobcards) is checked in the handler.
 * Round 3: POST /mrp-runs takes an optional projectId (a project-scoped plan; pm read checked in the
 * handler); converting a project plan books the requisition / jobcards to that project.
 */
export const mrpExt: ApiExtension = {
  name: "mrp",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a === RUNS) {
      if (method === "GET") {
        if (!b) return READ;
        if (posInt(b) && !c) return READ;
        return undefined;
      }
      if (method === "POST") {
        if (!b) return WRITE;
        if (posInt(b) && c && RUN_ACTIONS.has(c) && !d) return WRITE;
      }
      return undefined;
    }
    if (a === FORECASTS) {
      if (method === "GET" && !b) return READ;
      if (method === "POST" && !b) return WRITE;
      if ((method === "PUT" || method === "DELETE") && posInt(b) && !c) return WRITE;
    }
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a === RUNS) {
      if (!b) return listMrpRuns(user);
      const id = posInt(b);
      if (id && !c) return getMrpRun(id, user);
      return null;
    }
    if (a === FORECASTS && !b) return listForecasts(req.nextUrl.searchParams);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a === RUNS) {
      if (!b) return createMrpRun(body, user);
      if (c && !d && RUN_ACTIONS.has(c)) {
        const id = posInt(b);
        if (!id) return bad("Invalid MRP run id");
        return mrpRunAction(id, c, body, user);
      }
      return null;
    }
    if (a === FORECASTS && !b) return createForecast(body, user);
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== FORECASTS || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid forecast id");
    return updateForecast(id, body, user);
  },

  async del(_req, segments, user) {
    const [a, b, c] = segments;
    if (a !== FORECASTS || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid forecast id");
    return deleteForecast(id, user);
  },
};
