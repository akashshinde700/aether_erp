import { bad, posInt } from "@/lib/api";
import { ROLES, can } from "@/lib/permissions";
import type { RoutePermission } from "@/server/api/rbac";
import type { ApiExtension } from "./types";
import {
  createProforma, deleteProforma, getProforma, listProformas, proformaAction, proformaPrefillResponse, updateProforma,
} from "../proforma";

const RESOURCE = "proforma-invoices";
const STATUS_ACTIONS = new Set(["send", "accept", "cancel"]);
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;

/** Converting creates a draft tax invoice: proforma write AND invoice write (the handler checks again). */
export const convertPermission: RoutePermission = {
  kind: "roles",
  roles: ROLES.filter((r) => can(r, RESOURCE, "write") && can(r, "invoices", "write")),
  label: "convert proforma invoices into tax invoices",
};

/**
 * Proforma invoices: create from quotation / sales order / deal, send, accept, convert to a tax invoice
 * (module "proforma-invoices"; pages /proforma-invoices). Models ProformaInvoice, ProformaInvoiceLine.
 *
 *   GET    /proforma-invoices                 list (?status= incl. EXPIRED, ?partyId=, ?q=)
 *   GET    /proforma-invoices/prefill         new-form defaults (?quotationId= | ?salesOrderId= | ?dealId= | ?copyFrom= | ?partyId=)
 *   GET    /proforma-invoices/:id             one proforma with lines, advances and the allowed actions
 *   POST   /proforma-invoices                 create (DRAFT, or SENT with sendNow)
 *   PUT    /proforma-invoices/:id             edit (DRAFT and SENT only)
 *   DELETE /proforma-invoices/:id             delete a draft without advances
 *   POST   /proforma-invoices/:id/send|accept|cancel
 *   POST   /proforma-invoices/:id/convert     DRAFT tax invoice through the invoice API
 */
export const proformaExt: ApiExtension = {
  name: "proforma-invoices",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return undefined;
    if (method === "GET") {
      if (!b) return read;
      if (b === "prefill" && !c) return write;
      if (posInt(b) && !c) return read;
      return undefined;
    }
    if (method === "POST") {
      if (!b) return write;
      if (posInt(b) && c && !d) {
        if (STATUS_ACTIONS.has(c)) return write;
        if (c === "convert") return convertPermission;
      }
      return undefined;
    }
    if ((method === "PUT" || method === "DELETE") && posInt(b) && !c) return write;
    return undefined;
  },

  async get(req, segments) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return listProformas(req.nextUrl.searchParams);
    if (b === "prefill" && !c) return proformaPrefillResponse(req.nextUrl.searchParams);
    const id = posInt(b);
    if (id && !c) return getProforma(id);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createProforma(body, user);
    if (c && !d) {
      const id = posInt(b);
      if (!id) return bad("Invalid proforma invoice id");
      return proformaAction(id, c, body, user);
    }
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid proforma invoice id");
    return updateProforma(id, body, user);
  },

  async del(_req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid proforma invoice id");
    return deleteProforma(id, user);
  },
};
