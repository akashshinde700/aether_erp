import type { ApiExtension } from "./types";
import type { RoutePermission } from "@/server/api/rbac";
import { HttpError, ok, posInt } from "@/lib/api";
import {
  addRfqSuppliers,
  awardRfq,
  cancelRfq,
  closeRfq,
  comparisonOf,
  createItemVendor,
  createRfq,
  createRfqPurchaseOrders,
  createSupplierQuote,
  declineRfqSupplier,
  deleteItemVendor,
  deleteRfq,
  deleteSupplierQuote,
  getItemVendor,
  getSupplierQuote,
  linkRfqLineItem,
  listItemVendors,
  listRfqs,
  listSupplierQuotes,
  loadRfq,
  reinstateSupplierQuote,
  rejectSupplierQuote,
  removeRfqSupplier,
  rfqHistory,
  sendRfq,
  updateItemVendor,
  updateRfq,
  updateSupplierQuote,
} from "@/server/api/rfqs";

/**
 * RFQs, supplier invitations, supplier quotes, quote comparison and award, vendor price list
 * (module "rfqs"; pages /rfqs, /vendor-prices). Models Rfq, RfqLine, RfqSupplier, SupplierQuote,
 * SupplierQuoteLine, ItemVendor.
 *
 *   GET    /rfqs                          list (?status=&supplierId=&requisitionId=&q=)
 *   GET    /rfqs/:id                      detail + comparison
 *   GET    /rfqs/:id/compare              comparison matrix (landed cost, L1/L2)
 *   GET    /rfqs/:id/history              audit trail
 *   POST   /rfqs                          create (DRAFT)
 *   PUT    /rfqs/:id                      edit (DRAFT: everything; SENT/QUOTED: due date, terms, notes)
 *   DELETE /rfqs/:id                      delete a draft
 *   POST   /rfqs/:id/send                 mark sent to suppliers
 *   POST   /rfqs/:id/suppliers            invite more suppliers
 *   DELETE /rfqs/:id/suppliers/:partyId   remove a supplier without a quote
 *   POST   /rfqs/:id/decline              supplier declined { partyId, reason }
 *   POST   /rfqs/:id/lines/:lineId/link-item  link a free-text line to an item
 *   POST   /rfqs/:id/award                award { mode: "L1" } or { picks[] } → POs (needs purchase-orders write)
 *   POST   /rfqs/:id/create-pos           retry POs for awarded suppliers (needs purchase-orders write)
 *   POST   /rfqs/:id/close | /cancel      close an awarded RFQ / cancel with a reason
 *   GET/POST /supplier-quotes, GET/PUT/DELETE /supplier-quotes/:id, POST /supplier-quotes/:id/(reject|reinstate)
 *   GET/POST /item-vendors (?itemId=&partyId=&q=&preferred=1&active=1), GET/PUT/DELETE /item-vendors/:id
 */

const READ: RoutePermission = { kind: "module", module: "rfqs", action: "read" };
const WRITE: RoutePermission = { kind: "module", module: "rfqs", action: "write" };
const RFQ_POST_ACTIONS = new Set(["send", "suppliers", "decline", "award", "create-pos", "close", "cancel"]);
const QUOTE_POST_ACTIONS = new Set(["reject", "reinstate"]);
const isId = (s: string | undefined) => posInt(s) !== null;

function rfqPermission(method: string, seg: string[]): RoutePermission | undefined {
  const [, id, sub, subId, sub2] = seg;
  if (method === "GET") {
    if (seg.length === 1) return READ;
    if (seg.length === 2 && isId(id)) return READ;
    if (seg.length === 3 && isId(id) && (sub === "compare" || sub === "history")) return READ;
    return undefined;
  }
  if (method === "POST") {
    if (seg.length === 1) return WRITE;
    if (seg.length === 3 && isId(id) && RFQ_POST_ACTIONS.has(sub)) return WRITE;
    if (seg.length === 5 && isId(id) && sub === "lines" && isId(subId) && sub2 === "link-item") return WRITE;
    return undefined;
  }
  if (method === "PUT") return seg.length === 2 && isId(id) ? WRITE : undefined;
  if (method === "DELETE") {
    if (seg.length === 2 && isId(id)) return WRITE;
    if (seg.length === 4 && isId(id) && sub === "suppliers" && isId(subId)) return WRITE;
  }
  return undefined;
}

function crudPermission(method: string, seg: string[], postActions?: Set<string>): RoutePermission | undefined {
  const [, id, sub] = seg;
  if (method === "GET") return seg.length === 1 || (seg.length === 2 && isId(id)) ? READ : undefined;
  if (method === "POST") {
    if (seg.length === 1) return WRITE;
    if (postActions && seg.length === 3 && isId(id) && postActions.has(sub)) return WRITE;
    return undefined;
  }
  if (method === "PUT" || method === "DELETE") return seg.length === 2 && isId(id) ? WRITE : undefined;
  return undefined;
}

const idOf = (s: string) => {
  const id = posInt(s);
  if (!id) throw new HttpError("Invalid id", 400);
  return id;
};

export const rfqsExt: ApiExtension = {
  name: "rfqs",

  permission(method, segments) {
    switch (segments[0]) {
      case "rfqs": return rfqPermission(method, segments);
      case "supplier-quotes": return crudPermission(method, segments, QUOTE_POST_ACTIONS);
      case "item-vendors": return crudPermission(method, segments);
      default: return undefined;
    }
  },

  async get(req, segments) {
    const [root, rawId, sub] = segments;
    const params = req.nextUrl.searchParams;
    if (root === "rfqs") {
      if (segments.length === 1) return ok(await listRfqs(params));
      const rfq = await loadRfq(idOf(rawId));
      if (!rfq) throw new HttpError("RFQ not found", 404);
      if (segments.length === 2) return ok({ ...rfq, comparison: comparisonOf(rfq) });
      if (sub === "compare") return ok(comparisonOf(rfq));
      if (sub === "history") return ok(await rfqHistory(rfq));
      return null;
    }
    if (root === "supplier-quotes") {
      if (segments.length === 1) return ok(await listSupplierQuotes(params));
      const quote = await getSupplierQuote(idOf(rawId));
      if (!quote) throw new HttpError("Supplier quote not found", 404);
      return ok(quote);
    }
    if (root === "item-vendors") {
      if (segments.length === 1) return ok(await listItemVendors(params));
      const row = await getItemVendor(idOf(rawId));
      if (!row) throw new HttpError("Price list row not found", 404);
      return ok(row);
    }
    return null;
  },

  async post(_req, segments, body, user) {
    const [root, rawId, sub, rawSubId] = segments;
    if (root === "rfqs") {
      if (segments.length === 1) return createRfq(body, user);
      const id = idOf(rawId);
      if (segments.length === 5) return linkRfqLineItem(id, idOf(rawSubId), body, user);
      switch (sub) {
        case "send": return sendRfq(id, body, user);
        case "suppliers": return addRfqSuppliers(id, body, user);
        case "decline": return declineRfqSupplier(id, body, user);
        case "award": return awardRfq(id, body, user);
        case "create-pos": return createRfqPurchaseOrders(id, user);
        case "close": return closeRfq(id, user);
        case "cancel": return cancelRfq(id, body, user);
        default: return null;
      }
    }
    if (root === "supplier-quotes") {
      if (segments.length === 1) return createSupplierQuote(body, user);
      const id = idOf(rawId);
      if (sub === "reject") return rejectSupplierQuote(id, body, user);
      if (sub === "reinstate") return reinstateSupplierQuote(id, user);
      return null;
    }
    if (root === "item-vendors" && segments.length === 1) return createItemVendor(body, user);
    return null;
  },

  async put(_req, segments, body, user) {
    const [root, rawId] = segments;
    if (segments.length !== 2) return null;
    if (root === "rfqs") return updateRfq(idOf(rawId), body, user);
    if (root === "supplier-quotes") return updateSupplierQuote(idOf(rawId), body, user);
    if (root === "item-vendors") return updateItemVendor(idOf(rawId), body, user);
    return null;
  },

  async del(_req, segments, user) {
    const [root, rawId, sub, rawSubId] = segments;
    if (root === "rfqs") {
      if (segments.length === 2) return deleteRfq(idOf(rawId), user);
      if (segments.length === 4 && sub === "suppliers") return removeRfqSupplier(idOf(rawId), idOf(rawSubId), user);
      return null;
    }
    if (segments.length !== 2) return null;
    if (root === "supplier-quotes") return deleteSupplierQuote(idOf(rawId), user);
    if (root === "item-vendors") return deleteItemVendor(idOf(rawId), user);
    return null;
  },
};
