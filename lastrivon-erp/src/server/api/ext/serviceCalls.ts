import { bad, ok, posInt } from "@/lib/api";
import type { RoutePermission } from "@/server/api/rbac";
import type { ApiExtension } from "./types";
import {
  BILL_ROLES, addSpareTx, addVisitTx, billingPreview, contractAction, createContract, createServiceCall, deleteContract,
  deleteSpare, deleteVisit, getContractResponse, getServiceCallResponse, issueSparesTx, listContracts, listServiceCalls,
  loadServiceCall, returnSpareTx, serviceCallAction, serviceCallContext, serviceCallTimeline, serviceEngineers, serviceItems,
  spareStockResponse, updateContract, updateServiceCall, updateSpare,
} from "../serviceCalls";
import { prisma } from "@/lib/db";

const RESOURCE = "service-calls";
const CONTRACTS = "service-contracts";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;

/** Raising an invoice from a call or a contract: service-call write AND invoice write (the handler checks again). */
export const serviceBillPermission: RoutePermission = { kind: "roles", roles: [...BILL_ROLES], label: "raise invoices for service calls and contracts" };

/** Desk-only steps; the others are open to readers and narrowed to the assigned engineer by the handler (row check). */
const DESK_ACTIONS = new Set(["assign", "cancel"]);
const ENGINEER_ACTIONS = new Set(["start", "hold", "resume", "resolve", "close", "reopen"]);
const CONTRACT_ACTIONS = new Set(["cancel", "renew"]);

/**
 * Service: AMC / warranty contracts, service calls, visits and spare parts (module "service-calls";
 * pages /service-calls, /service-calls/contracts). Models ServiceContract, ServiceCall, ServiceVisit, ServiceSparePart.
 *
 *   GET    /service-calls                          list + KPIs (?status= incl. ACTIVE|OVERDUE|TO_BILL, ?callType=, ?priority=, ?assignedToId=|me|none, ?partyId=, ?q=)
 *   GET    /service-calls/context                  call-form context (?partyId=&itemId=&serialNo=&serialId=&openedAt=): defaults, serials, coverage, open calls (service desk)
 *   GET    /service-calls/engineers                assignable engineers with their open-call load (service desk)
 *   GET    /service-calls/:id                      one call with visits, spares, SLA, billing and allowed actions
 *   GET    /service-calls/:id/billing|stock|timeline
 *   POST   /service-calls                          log a call (service desk)
 *   PUT    /service-calls/:id                      edit details (service desk)
 *   POST   /service-calls/:id/assign|cancel        service desk
 *   POST   /service-calls/:id/start|hold|resume|resolve|close|reopen   desk or the assigned engineer
 *   POST   /service-calls/:id/visits · DELETE /service-calls/:id/visits/:visitId
 *   POST   /service-calls/:id/spares · PUT|DELETE /service-calls/:id/spares/:partId
 *   POST   /service-calls/:id/spares/issue · POST /service-calls/:id/spares/:partId/return   (stores: service desk)
 *   POST   /service-calls/:id/bill                 DRAFT sales invoice (service charge + chargeable spares)
 *   GET    /service-contracts · GET /service-contracts/:id
 *   POST   /service-contracts · PUT|DELETE /service-contracts/:id · POST /service-contracts/:id/cancel|renew|bill
 */
export const serviceCallsExt: ApiExtension = {
  name: "service-calls",

  permission(method, segments) {
    const [a, b, c, d, e] = segments;
    if (a === RESOURCE) {
      const id = posInt(b);
      if (method === "GET") {
        if (!b) return read;
        // The call / contract forms are desk-only; their lookups (any customer's contacts, serials and
        // contracts; the users who can take calls) are not for every reader.
        if ((b === "context" || b === "engineers") && !c) return write;
        if (b === "service-items" && !c) return read;
        if (id && !c) return read;
        if (id && (c === "billing" || c === "stock" || c === "timeline") && !d) return read;
        return undefined;
      }
      if (method === "POST") {
        if (!b) return write;
        if (!id || !c) return undefined;
        if (!d) {
          if (DESK_ACTIONS.has(c)) return write;
          if (ENGINEER_ACTIONS.has(c)) return read;
          if (c === "visits" || c === "spares") return read;
          if (c === "bill") return serviceBillPermission;
          return undefined;
        }
        if (c === "spares" && d === "issue" && !e) return write;
        if (c === "spares" && posInt(d) && e === "return" && segments.length === 5) return write;
        return undefined;
      }
      if (method === "PUT") {
        if (id && !c) return write;
        if (id && c === "spares" && posInt(d) && !e) return read;
        return undefined;
      }
      if (method === "DELETE") {
        if (id && (c === "visits" || c === "spares") && posInt(d) && !e) return read;
        return undefined;
      }
      return undefined;
    }
    if (a === CONTRACTS) {
      const id = posInt(b);
      if (method === "GET") return !b || (id && !c) ? read : undefined;
      if (method === "POST") {
        if (!b) return write;
        if (id && c && !d) {
          if (CONTRACT_ACTIONS.has(c)) return write;
          if (c === "bill") return serviceBillPermission;
        }
        return undefined;
      }
      if ((method === "PUT" || method === "DELETE") && id && !c) return write;
    }
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c, d] = segments;
    if (a === RESOURCE) {
      if (!b) return listServiceCalls(req.nextUrl.searchParams, user);
      if (b === "context" && !c) return ok(await serviceCallContext(req.nextUrl.searchParams));
      if (b === "engineers" && !c) return ok({ engineers: await serviceEngineers() });
      if (b === "service-items" && !c) return ok({ items: await serviceItems() });
      const id = posInt(b);
      if (!id || d) return null;
      if (!c) return getServiceCallResponse(id, user);
      if (c === "stock") return spareStockResponse(id);
      const call = await loadServiceCall(id);
      if (!call) return bad("Service call not found", 404);
      if (c === "billing") return ok({ ...billingPreview(call), serviceItems: await serviceItems() });
      if (c === "timeline") return ok({ events: await serviceCallTimeline(call) });
      return null;
    }
    if (a === CONTRACTS) {
      if (!b) return listContracts(req.nextUrl.searchParams);
      const id = posInt(b);
      if (id && !c) return getContractResponse(id, user);
    }
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d, e] = segments;
    if (a === RESOURCE) {
      if (!b) return createServiceCall(body, user);
      const id = posInt(b);
      if (!id) return bad("Invalid service call id");
      if (c === "visits" && !d) return ok(await prisma.$transaction((tx) => addVisitTx(tx, id, body, user), { timeout: 30_000 }), 201);
      if (c === "spares" && !d) return ok(await prisma.$transaction((tx) => addSpareTx(tx, id, body, user), { timeout: 30_000 }), 201);
      if (c === "spares" && d === "issue" && !e) return ok(await prisma.$transaction((tx) => issueSparesTx(tx, id, body, user), { timeout: 60_000 }));
      const partId = posInt(d);
      if (c === "spares" && partId && e === "return") return ok(await prisma.$transaction((tx) => returnSpareTx(tx, id, partId, body, user), { timeout: 30_000 }));
      if (c && !d) return serviceCallAction(id, c, body, user);
      return null;
    }
    if (a === CONTRACTS) {
      if (!b) return createContract(body, user);
      const id = posInt(b);
      if (!id) return bad("Invalid contract id");
      if (c && !d) return contractAction(id, c, body, user);
    }
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    const id = posInt(b);
    if (a === RESOURCE) {
      if (!id) return bad("Invalid service call id");
      if (!c) return updateServiceCall(id, body, user);
      const partId = posInt(d);
      if (c === "spares" && partId) return updateSpare(id, partId, body, user);
      return null;
    }
    if (a === CONTRACTS && !c) {
      if (!id) return bad("Invalid contract id");
      return updateContract(id, body, user);
    }
    return null;
  },

  async del(_req, segments, user) {
    const [a, b, c, d] = segments;
    const id = posInt(b);
    if (a === RESOURCE) {
      if (!id) return bad("Invalid service call id");
      const childId = posInt(d);
      if (c === "visits" && childId) return deleteVisit(id, childId, user);
      if (c === "spares" && childId) return deleteSpare(id, childId, user);
      return null;
    }
    if (a === CONTRACTS && !c) {
      if (!id) return bad("Invalid contract id");
      return deleteContract(id, user);
    }
    return null;
  },
};
