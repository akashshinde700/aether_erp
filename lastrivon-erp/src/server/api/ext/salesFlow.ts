import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import {
  closeSalesOrder, quotationAction, quotationCredit, salesOrderCredit, updateQuotation,
} from "../salesFlow";

const QUOTATION_ACTIONS = new Set(["send", "approve", "reject", "revise"]);
const quotationsRead = { kind: "module", module: "quotations", action: "read" } as const;
const quotationsWrite = { kind: "module", module: "quotations", action: "write" } as const;
const ordersRead = { kind: "module", module: "sales-orders", action: "read" } as const;
const ordersWrite = { kind: "module", module: "sales-orders", action: "write" } as const;

/**
 * Round 3 · B5 salesGates (logic in ../salesFlow.ts). New routes only — create, convert and confirm
 * stay on the built-in createDoc / runAction paths, which delegate to salesFlow.ts.
 *
 *   PUT  /quotations/:id                        edit a draft (quotations write)
 *   POST /quotations/:id/send|approve|reject|revise   (quotations write)
 *   GET  /quotations/:id/credit                 credit check for converting it (quotations read + invoices read)
 *   POST /sales-orders/:id/close {reason}       short-close → COMPLETED (sales-orders write)
 *   GET  /sales-orders/:id/credit               credit check for confirming it (sales-orders read + invoices read)
 */
export const salesFlowExt: ApiExtension = {
  name: "salesFlow",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (!posInt(b) || d !== undefined) return undefined;
    if (a === "quotations") {
      if (method === "PUT" && !c) return quotationsWrite;
      if (method === "POST" && c && QUOTATION_ACTIONS.has(c)) return quotationsWrite;
      if (method === "GET" && c === "credit") return quotationsRead;
      return undefined;
    }
    if (a === "sales-orders") {
      if (method === "POST" && c === "close") return ordersWrite;
      if (method === "GET" && c === "credit") return ordersRead;
    }
    return undefined;
  },

  async get(_req, segments, user) {
    const [a, b, c, d] = segments;
    if (c !== "credit" || d !== undefined) return null;
    const id = posInt(b);
    if (!id) return null;
    if (a === "quotations") return quotationCredit(id, user);
    if (a === "sales-orders") return salesOrderCredit(id, user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (!c || d !== undefined) return null;
    if (a === "quotations" && QUOTATION_ACTIONS.has(c)) {
      const id = posInt(b);
      if (!id) return bad("Invalid quotation id");
      return quotationAction(id, c, body, user);
    }
    if (a === "sales-orders" && c === "close") {
      const id = posInt(b);
      if (!id) return bad("Invalid sales order id");
      return closeSalesOrder(id, body, user);
    }
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== "quotations" || c !== undefined) return null;
    const id = posInt(b);
    if (!id) return null;
    return updateQuotation(id, body, user);
  },

  del: async () => null,
};
