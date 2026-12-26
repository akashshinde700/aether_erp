import { posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import { amendPurchaseOrder, cancelPurchaseOrder, listPendingReceipts, shortClosePurchaseOrder, updatePurchaseOrder } from "../purchaseFlow";

const PO = "purchase-orders";
const read = { kind: "module", module: PO, action: "read" } as const;
const write = { kind: "module", module: PO, action: "write" } as const;

/**
 * Round 3 · B1 purchaseControls.
 * - POST /purchase-orders/:id/approve|reject: route level needs purchase-orders read only; the handler
 *   (actions.ts → purchaseFlow.ts) checks the APPROVE_PO grant, its value limit and maker-checker DB-fresh.
 * - POST /purchase-orders/:id/cancel|short-close {reason}: purchase-orders write (short-close also
 *   needs APPROVE_PO in the handler).
 * - GET /purchase/pending-receipts?partyId=&poId=&overdue=1: open PO lines still to be received.
 * - Round 6: PUT /purchase-orders/:id edits a DRAFT / REJECTED PO; POST /purchase-orders/:id/amend
 *   {reason, …} amends an APPROVED / PARTIALLY_RECEIVED one (purchase-orders write; the handler applies
 *   the receipt floors and sends it back for approval when the total rises).
 * Submit and the remaining PO routes keep the rules of rbac.ts.
 */
export const purchaseFlowExt: ApiExtension = {
  name: "purchaseFlow",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (method === "GET" && a === "purchase" && b === "pending-receipts" && !c) return read;
    if (method === "PUT" && a === PO && posInt(b) && !c) return write;
    if (method !== "POST" || a !== PO || !posInt(b) || !c || d) return undefined;
    if (c === "approve" || c === "reject") return read;
    if (c === "cancel" || c === "short-close" || c === "amend") return write;
    return undefined;
  },

  async get(req, segments) {
    const [a, b, c] = segments;
    if (a !== "purchase" || b !== "pending-receipts" || c) return null;
    return listPendingReceipts(req.nextUrl.searchParams);
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== PO || !b || d || (c !== "cancel" && c !== "short-close" && c !== "amend")) return null;
    const id = posInt(b);
    if (!id) return null; // not a route this extension declares (permission() is undefined for it)
    if (c === "amend") return amendPurchaseOrder(id, body, user);
    return c === "cancel" ? cancelPurchaseOrder(id, body, user) : shortClosePurchaseOrder(id, body, user);
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== PO || !b || c) return null;
    const id = posInt(b);
    if (!id) return null;
    return updatePurchaseOrder(id, body, user);
  },
};
