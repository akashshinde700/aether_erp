import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import {
  attentionResponse, cancelEwayBill, createEwayBill, deleteEwayBill, ewayBillJson, exportEwayBills, extendEwayBill,
  generateEwayBill, getEwayBillDetail, listEwayBills, prefillResponse, updateEwayBill, updateEwbVehicle,
} from "../ewayBills";

const RESOURCE = "eway-bills";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;
/** GET /eway-bills/<word> routes (checked before ids). */
const READ_VIEWS = new Set(["export", "prefill", "attention"]);
/** POST /eway-bills/:id/<action>. */
const ACTIONS = new Set(["generate", "cancel", "extend", "vehicle"]);

/**
 * E-way bills from invoices, dispatches and delivery challans: Part A / Part B, vehicle updates,
 * cancel, extension, portal JSON (module "eway-bills"; pages /eway-bills). Models EwayBill,
 * EwayBillItem, EwayBillVehicleUpdate. Prefill and create also need read access to the source
 * document's module (checked in the handlers).
 */
export const ewayBillsExt: ApiExtension = {
  name: "eway-bills",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return undefined;
    if (method === "GET") {
      if (!b) return read;
      if (READ_VIEWS.has(b) && !c) return read;
      if (posInt(b) && !c) return read;
      if (posInt(b) && c === "json" && !d) return read;
      return undefined;
    }
    if (method === "POST") {
      if (!b) return write;
      if (posInt(b) && c && ACTIONS.has(c) && !d) return write;
      return undefined;
    }
    if ((method === "PUT" || method === "DELETE") && posInt(b) && !c) return write;
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return listEwayBills(req);
    if (b === "export") return exportEwayBills(req.nextUrl.searchParams.get("ids"), user);
    if (b === "prefill") return prefillResponse(req.nextUrl, user);
    if (b === "attention") return attentionResponse();
    const id = posInt(b);
    if (!id) return null;
    if (!c) return getEwayBillDetail(id);
    if (c === "json") return ewayBillJson(id, ["1", "true"].includes(req.nextUrl.searchParams.get("check") ?? ""), user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createEwayBill(body, user);
    const id = posInt(b);
    if (!id || !c || d) return id ? null : bad("Invalid e-way bill id");
    if (c === "generate") return generateEwayBill(id, body, user);
    if (c === "cancel") return cancelEwayBill(id, body, user);
    if (c === "extend") return extendEwayBill(id, body, user);
    if (c === "vehicle") return updateEwbVehicle(id, body, user);
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid e-way bill id");
    return updateEwayBill(id, body, user);
  },

  async del(_req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid e-way bill id");
    return deleteEwayBill(id, user);
  },
};
