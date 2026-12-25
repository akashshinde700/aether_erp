import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import {
  createTransfer, getTransfer, isTransferAction, listTransfers, transferAction, updateTransfer,
} from "../stockTransfers";

/**
 * Round 3 · A4 stockTransfers: the inter-warehouse transfer document. Only these exact routes are
 * claimed; everything else (including /stock and the lot screen's own transfer) stays with the
 * other rules.
 *
 *   GET  /stock-transfers              stock-transfers read
 *   GET  /stock-transfers/:id          stock-transfers read (+ work-order scope for project engineers)
 *   POST /stock-transfers              stock-transfers write (creates a DRAFT)
 *   PUT  /stock-transfers/:id          stock-transfers write (DRAFT only)
 *   POST /stock-transfers/:id/post     stock-transfers write (+ QC_SIGNOFF, DB-fresh, out of QC hold / rejection)
 *   POST /stock-transfers/:id/cancel   stock-transfers write {reason} (+ QC_SIGNOFF when the posted
 *                                      transfer's destination is QC hold / rejection)
 */
const RESOURCE = "stock-transfers";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;

export const stockTransfersExt: ApiExtension = {
  name: "stockTransfers",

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
      if (posInt(b) && isTransferAction(c) && !d) return write;
      return undefined;
    }
    if (method === "PUT") {
      if (posInt(b) && !c) return write;
      return undefined;
    }
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return listTransfers(req.nextUrl.searchParams, user);
    const id = posInt(b);
    if (id && !c) return getTransfer(id, user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE) return null;
    if (!b) return createTransfer(body, user);
    if (!isTransferAction(c) || d) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid stock transfer id");
    return transferAction(id, c, body, user);
  },

  async put(_req, segments, body, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid stock transfer id");
    return updateTransfer(id, body, user);
  },

  del: async () => null,
};
