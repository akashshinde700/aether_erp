import { bad, posInt } from "@/lib/api";
import type { RoleName } from "@/lib/permissions";
import type { ApiExtension } from "./types";
import {
  closeFinancialYear, getBooksStatus, getStockValuationPreview, lockBooks, reopenBooks, reverseJournal, revalueStock,
} from "../books";

const ADMIN_MANAGER: RoleName[] = ["ADMIN", "MANAGER"];
const ADMIN_ONLY: RoleName[] = ["ADMIN"];

/**
 * Round 3 · A9 booksValuation (src/server/api/books.ts):
 *
 *   GET  /books/status                 authenticated (history only for Admin / Manager)
 *   POST /books/lock                   Admin, Manager
 *   POST /books/close-fy               Admin, Manager
 *   POST /books/reopen                 Admin
 *   POST /journals/:id/reverse         journals write
 *   GET  /stock-valuation/preview      Admin, Manager
 *   POST /stock-valuation/revalue      Admin
 *
 * The handlers repeat the role / module check (defence in depth) and every write runs in one
 * transaction with an audit row.
 */
export const booksExt: ApiExtension = {
  name: "books",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a === "books" && b && !c) {
      if (method === "GET" && b === "status") return { kind: "authenticated" };
      if (method === "POST" && b === "lock") return { kind: "roles", roles: ADMIN_MANAGER, label: "lock the books" };
      if (method === "POST" && b === "close-fy") return { kind: "roles", roles: ADMIN_MANAGER, label: "close a financial year" };
      if (method === "POST" && b === "reopen") return { kind: "roles", roles: ADMIN_ONLY, label: "reopen locked books" };
      return undefined;
    }
    if (a === "journals" && method === "POST" && posInt(b) && c === "reverse" && !d) {
      return { kind: "module", module: "journals", action: "write" };
    }
    if (a === "stock-valuation" && b && !c) {
      if (method === "GET" && b === "preview") return { kind: "roles", roles: ADMIN_MANAGER, label: "view the stock valuation" };
      if (method === "POST" && b === "revalue") return { kind: "roles", roles: ADMIN_ONLY, label: "post a stock revaluation" };
    }
    return undefined;
  },

  async get(req, segments, user) {
    const [a, b, c] = segments;
    if (a === "books" && b === "status" && !c) return getBooksStatus(user);
    if (a === "stock-valuation" && b === "preview" && !c) return getStockValuationPreview(req.nextUrl.searchParams.get("asOf"), user);
    return null;
  },

  async post(_req, segments, body, user) {
    const [a, b, c, d] = segments;
    if (a === "books" && b && !c) {
      if (b === "lock") return lockBooks(body, user);
      if (b === "close-fy") return closeFinancialYear(body, user);
      if (b === "reopen") return reopenBooks(body, user);
      return null;
    }
    if (a === "journals" && c === "reverse" && !d) {
      const id = posInt(b);
      if (!id) return bad("Invalid journal id", 400);
      return reverseJournal(id, body, user);
    }
    if (a === "stock-valuation" && b === "revalue" && !c) return revalueStock(body, user);
    return null;
  },

  put: async () => null,
  del: async () => null,
};
