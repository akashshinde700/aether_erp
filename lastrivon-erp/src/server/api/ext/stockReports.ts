import type { ApiExtension } from "./types";
import { bomVarianceReport, bucketsReport, inventoryPlanningReport, statementReport } from "../stockReports";

/**
 * Round 3 · A5 stockReports: read-only stock reports under /stock-reports.
 *   GET /stock-reports/statement            reports read (period stock statement, CSV)
 *   GET /stock-reports/bom-variance         reports read (BOM standard vs actual consumption, CSV)
 *   GET /stock-reports/inventory-planning   reports read (slow / dead stock, reorder suggestions, CSV)
 *   GET /stock-reports/buckets              stock read   (available / reserved / WIP / blocked per item)
 * Every other method or path under /stock-reports is undeclared (404); nothing outside it is claimed.
 */
const RESOURCE = "stock-reports";
const reportsRead = { kind: "module", module: "reports", action: "read" } as const;
const stockRead = { kind: "module", module: "stock", action: "read" } as const;

const REPORTS = {
  statement: { rule: reportsRead, handler: statementReport },
  "bom-variance": { rule: reportsRead, handler: bomVarianceReport },
  "inventory-planning": { rule: reportsRead, handler: inventoryPlanningReport },
  buckets: { rule: stockRead, handler: bucketsReport },
} as const;

type ReportKey = keyof typeof REPORTS;
const reportOf = (segments: string[]): ReportKey | null => {
  const [a, b, c] = segments;
  if (a !== RESOURCE || !b || c !== undefined) return null;
  return Object.prototype.hasOwnProperty.call(REPORTS, b) ? (b as ReportKey) : null;
};

export const stockReportsExt: ApiExtension = {
  name: "stockReports",

  permission(method, segments) {
    if (method !== "GET") return undefined;
    const key = reportOf(segments);
    return key ? REPORTS[key].rule : undefined;
  },

  async get(req, segments, user) {
    const key = reportOf(segments);
    if (!key) return null;
    return REPORTS[key].handler(req.nextUrl.searchParams, user);
  },

  post: async () => null,
  put: async () => null,
  del: async () => null,
};
