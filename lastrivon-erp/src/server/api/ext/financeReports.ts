import type { NextRequest } from "next/server";
import type { SessionUser } from "@/lib/auth";
import type { ApiExtension } from "./types";
import { balanceSheet, cashBook, payablesAging, profitAndLoss, supplierPerformance, trialBalance } from "../reports";

/**
 * Round 3 · A8 financeReports — read-only finance report routes (permission reports:read; every
 * handler also re-checks it). Receivables aging, the general ledger and GSTR-3B stay on their
 * built-in routes in reports.ts.
 *
 *  GET /reports/payables-aging?asOf&format=json|csv          open bills, supplier openings and advances, aged
 *  GET /reports/trial-balance?fy | from&to &format=json|csv  opening / movement / closing per account
 *  GET /reports/pnl?fy | from&to &format=json|csv            income and expenses by parent account
 *  GET /reports/balance-sheet?asOf&format=json|csv           assets = liabilities + equity (incl. P&L)
 *  GET /reports/cash-book?from&to&account&format=json|csv    cash / bank book with opening brought forward
 *  GET /reports/supplier-performance?asOf&days&format=json|csv  suppliers ranked by vendor scorecard
 */
type Handler = (req: NextRequest, user: SessionUser) => Promise<Response>;

const ROUTES: Record<string, Handler> = {
  "payables-aging": payablesAging,
  "trial-balance": trialBalance,
  pnl: profitAndLoss,
  "balance-sheet": balanceSheet,
  "cash-book": cashBook,
  "supplier-performance": supplierPerformance,
};

const REPORTS_READ = { kind: "module", module: "reports", action: "read" } as const;

function routeOf(segments: string[]): Handler | null {
  if (segments.length !== 2 || segments[0] !== "reports") return null;
  return Object.prototype.hasOwnProperty.call(ROUTES, segments[1]) ? ROUTES[segments[1]] : null;
}

export const financeReportsExt: ApiExtension = {
  name: "financeReports",
  permission: (method, segments) => (method === "GET" && routeOf(segments) ? REPORTS_READ : undefined),
  get: async (req, segments, user) => {
    const handler = routeOf(segments);
    return handler ? handler(req, user) : null;
  },
  post: async () => null,
  put: async () => null,
  del: async () => null,
};
