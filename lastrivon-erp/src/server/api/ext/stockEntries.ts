import { bad, posInt } from "@/lib/api";
import type { ApiExtension } from "./types";
import { getStockEntry, isStockEntryAction, stockEntryAction } from "../stockEntryFlow";

const RESOURCE = "stock-entries";
const read = { kind: "module", module: RESOURCE, action: "read" } as const;
const write = { kind: "module", module: RESOURCE, action: "write" } as const;

/**
 * Round 3 · B4 stockEntryControls: stock-entry submit / approve / reject / cancel and the detail read.
 *
 *   GET  /stock-entries/:id              stock-entries read
 *   POST /stock-entries/:id/submit       stock-entries write (DRAFT adjustment → pending approval)
 *   POST /stock-entries/:id/approve      stock-entries read + APPROVE_STOCK_ENTRY (checked DB-fresh in the handler)
 *   POST /stock-entries/:id/reject       stock-entries read + APPROVE_STOCK_ENTRY {reason}
 *   POST /stock-entries/:id/cancel       stock-entries write {reason}; a POSTED entry also needs a manager or APPROVE_STOCK_ENTRY
 *
 * Create (POST /stock-entries) and post (POST /stock-entries/:id/post) stay on the built-in routes
 * (createDoc / runAction), which delegate to src/server/api/stockEntryFlow.ts.
 */
export const stockEntriesExt: ApiExtension = {
  name: "stockEntries",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE || !posInt(b)) return undefined;
    if (method === "GET" && !c) return read;
    if (method === "POST" && c && !d) {
      if (c === "submit" || c === "cancel") return write;
      if (c === "approve" || c === "reject") return read;
    }
    return undefined;
  },

  async get(_req, segments, user) {
    const [a, b, c] = segments;
    if (a !== RESOURCE || !b || c) return null;
    const id = posInt(b);
    if (!id) return null;
    return getStockEntry(id, user);
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a !== RESOURCE || !b || !c || d || !isStockEntryAction(c)) return null;
    const id = posInt(b);
    if (!id) return bad("Invalid stock entry id");
    return stockEntryAction(id, c, body, user);
  },
};
