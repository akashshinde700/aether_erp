import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import {
  createDeliveryChallan, deliveryChallanAction, getDeliveryChallan, listDeliveryChallans, updateDeliveryChallan,
} from "../deliveryChallans";

const RESOURCE = "delivery-challans";
const WRITE_ACTIONS = new Set(["issue", "return", "close", "cancel"]);
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;

/** Delivery challans (GST Rule 55): create, edit draft, issue, returns, close, cancel, bill. */
export const deliveryChallansExt: ApiExtension = {
  name: "deliveryChallans",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return undefined;
    if (method === "GET") {
      if (!b) return read;
      if (posInt(b) && !c) return read;
      return undefined;
    }
    if (method === "POST") {
      if (!b) return write;
      if (posInt(b) && c && !d) {
        if (WRITE_ACTIONS.has(c)) return write;
        // Billing creates a sales invoice; the handler also requires delivery-challan write.
        if (c === "invoice") return { kind: "module", module: "invoices", action: "write" };
      }
      return undefined;
    }
    if (method === "PUT" && posInt(b) && !c) return write;
    return undefined;
  },

  async get(_req, segments) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return listDeliveryChallans();
    const id = posInt(b);
    if (id && !c) return getDeliveryChallan(id);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createDeliveryChallan(body, user);
    if (c && !d) {
      const id = posInt(b);
      if (!id) return bad("Invalid delivery challan id");
      return deliveryChallanAction(id, c, body, user);
    }
    return null;
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid delivery challan id");
    return updateDeliveryChallan(id, body, user);
  },
};
