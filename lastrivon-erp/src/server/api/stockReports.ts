/**
 * Round 3 · A5 stockReports: read-only stock reports (lib/stockReports does the work).
 *
 *   GET /stock-reports/statement?from&to&warehouseId&itemId&q&type&group=warehouse|item&format=csv
 *   GET /stock-reports/buckets?itemId&warehouseId&q&type&take&format=csv
 *   GET /stock-reports/bom-variance?from&to&jobcardId&projectId&itemId&componentId&format=csv
 *   GET /stock-reports/inventory-planning?q&type&categoryId&class&reorder&inactive&format=csv
 *
 * Route rules (ext/stockReports.ts): the statement, BOM variance and inventory planning are reports
 * (reports read: Admin, Manager, Staff); the buckets feed the stock page (stock read). The handlers
 * check the same module again. Query values are validated with zod; a bad value is a 422.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import type { SessionUser } from "@/lib/auth";
import { HttpError, ok } from "@/lib/api";
import { buildCsv } from "@/lib/csv";
import { can } from "@/lib/permissions";
import { todayISO } from "@/lib/format";
import {
  bomVariance,
  inventoryPlanning,
  isIsoDay,
  monthStart,
  stockBuckets,
  stockStatement,
  STATEMENT_FIELD_LABELS,
  STATEMENT_MOVEMENT_FIELDS,
  VARIANCE_STATUS_LABELS,
  MOVEMENT_CLASS_LABELS,
  type MovementClass,
} from "@/lib/stockReports";

const ITEM_TYPES = ["RAW_MATERIAL", "SEMI_FINISHED", "FINISHED", "CONSUMABLE", "SERVICE"] as const;
const MAX_ID = 2_147_483_647;

const blankToUndef = (v: unknown) => (v === "" || v === null ? undefined : v);
const idParam = z.preprocess(blankToUndef, z.coerce.number().int().positive().max(MAX_ID).optional());
const dayParam = z.preprocess(blankToUndef, z.string().refine(isIsoDay, "use a date in the form YYYY-MM-DD").optional());
const textParam = z.preprocess(blankToUndef, z.string().trim().max(100).optional());
const formatParam = z.preprocess(blankToUndef, z.enum(["json", "csv"]).optional());
const flagParam = z.preprocess(blankToUndef, z.enum(["1", "0", "true", "false"]).optional()).transform((v) => v === "1" || v === "true");

const statementQuery = z.object({
  from: dayParam,
  to: dayParam,
  warehouseId: idParam,
  itemId: idParam,
  q: textParam,
  type: z.preprocess(blankToUndef, z.enum(ITEM_TYPES).optional()),
  group: z.preprocess(blankToUndef, z.enum(["warehouse", "item"]).optional()),
  format: formatParam,
});

const bucketsQuery = z.object({
  itemId: idParam,
  warehouseId: idParam,
  q: textParam,
  type: z.preprocess(blankToUndef, z.enum(ITEM_TYPES).optional()),
  take: z.preprocess(blankToUndef, z.coerce.number().int().positive().max(5000).optional()),
  format: formatParam,
});

const varianceQuery = z.object({
  from: dayParam,
  to: dayParam,
  jobcardId: idParam,
  projectId: idParam,
  itemId: idParam,
  componentId: idParam,
  format: formatParam,
});

const planningQuery = z.object({
  q: textParam,
  type: z.preprocess(blankToUndef, z.enum(ITEM_TYPES).optional()),
  categoryId: idParam,
  class: z.preprocess(blankToUndef, z.enum(["ACTIVE", "SLOW", "DEAD", "NO_STOCK"]).optional()),
  reorder: flagParam,
  inactive: flagParam,
  format: formatParam,
});

/** Query string → validated object; the first problem is a 422 naming the parameter. */
function parseQuery<T>(schema: z.ZodType<T>, params: URLSearchParams): T {
  const raw: Record<string, string> = {};
  for (const [k, v] of params) if (!(k in raw)) raw[k] = v;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(`${where}${issue?.message ?? "invalid query"}`, 422);
  }
  return parsed.data;
}

function requireModule(user: SessionUser, module: "reports" | "stock"): void {
  if (!can(user.role, module, "read")) {
    throw new HttpError(`Your role (${user.role}) cannot read ${module === "reports" ? "reports" : "stock"}`, 403);
  }
}

function csvResponse(name: string, headers: string[], rows: unknown[][]): Response {
  return new NextResponse(`\uFEFF${buildCsv(headers, rows)}`, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name}-${todayISO()}.csv"`,
      "cache-control": "no-store",
    },
  });
}

/* ───────────────────────── statement ───────────────────────── */

export async function statementReport(params: URLSearchParams, user: SessionUser): Promise<Response> {
  requireModule(user, "reports");
  const f = parseQuery(statementQuery, params);
  const today = todayISO();
  const to = f.to ?? today;
  const from = f.from ?? monthStart(to);
  const data = await stockStatement({ from, to, warehouseId: f.warehouseId, itemId: f.itemId, q: f.q, type: f.type, group: f.group });
  if (f.format === "csv") {
    return csvResponse(
      `stock-statement-${from}-to-${to}`,
      [
        "Item code", "Item name", "Unit", "Warehouse code", "Warehouse name", "Opening",
        ...STATEMENT_MOVEMENT_FIELDS.map((k) => STATEMENT_FIELD_LABELS[k]),
        "Closing", "Total in", "Total out", "Reserved (now)", "Available (now)", "Unit value", "Closing value",
      ],
      data.rows.map((r) => [
        r.itemCode, r.itemName, r.uom ?? "", r.warehouseCode ?? "All", r.warehouseName ?? "All warehouses", r.opening,
        ...STATEMENT_MOVEMENT_FIELDS.map((k) => r[k]),
        r.closing, r.totalIn, r.totalOut, r.reserved, r.atp, r.rate, r.closingValue,
      ]),
    );
  }
  return ok(data);
}

/* ───────────────────────── buckets ───────────────────────── */

export async function bucketsReport(params: URLSearchParams, user: SessionUser): Promise<Response> {
  requireModule(user, "stock");
  const f = parseQuery(bucketsQuery, params);
  const data = await stockBuckets({ itemId: f.itemId, warehouseId: f.warehouseId, q: f.q, type: f.type, take: f.take ?? 1000 });
  if (f.format === "csv") {
    return csvResponse(
      "stock-buckets",
      ["Item code", "Item name", "Unit", "On hand", "Available", "Reserved", "Held lots", "WIP", "QC hold", "Rejected", "Pending GRN", "Blocked", "Inactive warehouses", "Unit value", "On-hand value"],
      data.rows.map((r) => [
        r.code, r.name, r.uom ?? "", r.onHand, r.available, r.reserved, r.held, r.wip, r.qcHold, r.rejected, r.pendingGrn, r.blocked, r.inactive, r.rate, r.onHandValue,
      ]),
    );
  }
  return ok(data);
}

/* ───────────────────────── BOM variance ───────────────────────── */

export async function bomVarianceReport(params: URLSearchParams, user: SessionUser): Promise<Response> {
  requireModule(user, "reports");
  const f = parseQuery(varianceQuery, params);
  const data = await bomVariance({ from: f.from, to: f.to, jobcardId: f.jobcardId, projectId: f.projectId, itemId: f.itemId, componentId: f.componentId });
  if (f.format === "csv") {
    const jobs = new Map(data.jobs.map((j) => [j.jobKey, j]));
    return csvResponse(
      "bom-variance",
      [
        "Job", "Job type", "Project", "Finished item", "Good output", "Component", "Component name", "Unit",
        "Standard qty", "Scrap %", "Allowed qty", "Production consumed", "Bay consumed", "Actual qty", "Variance qty",
        "Wastage %", "Status", "Unit value", "Standard value", "Actual value", "Variance value",
      ],
      data.lines.map((l) => {
        const j = jobs.get(l.jobKey);
        return [
          l.jobNo, l.jobType, j?.projectCode ?? "", j?.finishedCode ?? "", j?.output ?? 0, l.componentCode, l.componentName, l.uom ?? "",
          l.standardQty, l.scrapPct, l.allowedQty, l.productionQty, l.bayQty, l.actualQty, l.varianceQty,
          l.wastagePct ?? "", VARIANCE_STATUS_LABELS[l.status], l.rate, l.standardValue, l.actualValue, l.varianceValue,
        ];
      }),
    );
  }
  return ok(data);
}

/* ───────────────────────── inventory planning ───────────────────────── */

export async function inventoryPlanningReport(params: URLSearchParams, user: SessionUser): Promise<Response> {
  requireModule(user, "reports");
  const f = parseQuery(planningQuery, params);
  const data = await inventoryPlanning({
    q: f.q, type: f.type, categoryId: f.categoryId, movementClass: (f.class as MovementClass | undefined) ?? null,
    reorderOnly: f.reorder, includeInactive: f.inactive,
  });
  if (f.format === "csv") {
    return csvResponse(
      "inventory-planning",
      [
        "Item code", "Item name", "Type", "Category", "Unit", "On hand", "Reserved", "Available", "Min stock", "Reorder qty", "Max stock",
        "On order", "Open indents", "Last receipt", "Last issue", "Days idle", "Class", "Suggested", "To order", "Unit value", "Stock value", "Preferred vendor",
      ],
      data.rows.map((r) => [
        r.code, r.name, r.type, r.category ?? "", r.uom ?? "", r.onHand, r.reserved, r.atp, r.minStock, r.reorderQty ?? "", r.maxStock ?? "",
        r.onOrder, r.openIndent, r.lastReceipt ?? "", r.lastIssue ?? "", r.daysIdle ?? "", MOVEMENT_CLASS_LABELS[r.movementClass],
        r.suggested, r.toOrder, r.rate, r.value, r.preferredVendor ?? "",
      ]),
    );
  }
  return ok(data);
}
