import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, errorResponse, ok, posInt } from "@/lib/api";
import { parseBody } from "@/lib/validation";
import { nextNumber } from "@/lib/numbering";
import { businessDay, todayISO } from "@/lib/format";
import { can, canCreateJobcard } from "@/lib/permissions";
import { lineToStockFactor, scrapOf } from "@/lib/bom";
import { getControls, istDayOf } from "@/lib/controls";
import { assertProjectExecutable } from "@/lib/projectGate";
import { effectiveKind, isNettable } from "@/lib/warehouseKind";
import { HELD_LOT_STATUSES, describeRefs } from "@/lib/reservations";
import { OPEN_MR_STATUSES } from "@/lib/materialRequirements";
import {
  MRP_DEFAULT_HORIZON_DAYS, MRP_MAX_HORIZON_DAYS, MRP_MAX_REQUISITION_LINES, MRP_WARNINGS_MARKER,
  addDaysIso, canRunTransition, computeMrp, isIsoDay, isRunActionable, isoDayOf, mrpRound, parsePegging,
  parseWarehouseIds, splitRunNotes,
  type MrpEngineBom, type MrpEngineDemand, type MrpEngineInput, type MrpEngineItem, type MrpEngineReservation,
  type MrpEngineSupply, type MrpEngineWip, type MrpPeg, type MrpResult, type MrpVendorTerms,
} from "@/lib/mrp";

/**
 * MRP runs: gather demand (open sales orders, min stock, forecasts, manual lines) and supply
 * (stock, open POs, unordered requisitions, WIP jobcards / batches), run the pure planner in
 * src/lib/mrp.ts and store the result as an immutable snapshot. Planned purchase lines become
 * ONE draft purchase requisition; planned make lines become draft jobcards. A run posts
 * nothing itself: no stock, GST or journal.
 *
 * Status machine — run: DRAFT → COMPLETED (calculated) → FIRMED (first conversion) / CANCELLED;
 * line: OPEN → CONVERTED | IGNORED, IGNORED → OPEN (reopen).
 */

type Tx = Prisma.TransactionClient;

const OPEN_SO_STATUSES = ["CONFIRMED", "PROCESSING"] as const;
// DRAFT POs count: converting a requisition creates draft POs, and the plan must not order twice.
const OPEN_PO_STATUSES = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED"] as const;
const OPEN_REQ_STATUSES = ["PENDING_APPROVAL", "APPROVED"] as const;
const WIP_JOBCARD_STATUSES = ["DRAFT", "IN_PROGRESS", "ON_HOLD"] as const;
const OPEN_BATCH_STATUSES = ["PLANNED", "IN_PROGRESS"] as const;
const RUN_TX = { timeout: 60_000, maxWait: 15_000 } as const;
const MAX_SELECT = 500;

/* ───────── input schemas ───────── */

const flag = (fallback: boolean) =>
  z.union([z.boolean(), z.enum(["true", "false", "on", "off", "1", "0"]), z.null()]).optional()
    .transform((v) => (v === undefined || v === null ? fallback : v === true || v === "true" || v === "on" || v === "1"));

const idSchema = z.coerce.number().int("must be a whole number").positive("is required");

const isoDate = (label: string) =>
  z.string({ error: `${label} is required` }).trim()
    .transform((v) => (/^\d{4}-\d{2}-\d{2}T/.test(v) ? v.slice(0, 10) : v))
    .refine(isIsoDay, `${label} must be a valid date (YYYY-MM-DD)`);

const qtySchema = z.coerce.number({ error: "Quantity must be a number" })
  .refine((v) => Number.isFinite(v), "Quantity must be a number")
  .transform((v) => mrpRound(v, 3))
  .refine((v) => v > 0, "Quantity must be greater than zero")
  .refine((v) => v <= 1e9, "Quantity is too large");

const optText = (max: number) =>
  z.union([z.string(), z.null()]).optional()
    .transform((v) => (typeof v === "string" ? v.trim() : ""))
    .refine((v) => v.length <= max, `must be at most ${max} characters`)
    .transform((v) => v || null);

const manualLineSchema = z.object({
  itemId: idSchema,
  qty: qtySchema,
  date: isoDate("Required date"),
  notes: optText(200),
});

export const mrpRunSchema = z.object({
  horizonDays: z.coerce.number().int("Horizon must be whole days").min(1, "Horizon must be at least 1 day")
    .max(MRP_MAX_HORIZON_DAYS, `Horizon can be at most ${MRP_MAX_HORIZON_DAYS} days`).default(MRP_DEFAULT_HORIZON_DAYS),
  includeSalesOrders: flag(true),
  includeMinStock: flag(true),
  includeForecast: flag(false),
  includeOpenPOs: flag(true),
  includeRequisitions: flag(true),
  includeWip: flag(true),
  warehouseIds: z.array(idSchema).max(100, "Too many warehouses").nullable().optional(),
  manualLines: z.array(manualLineSchema).max(200, "At most 200 manual lines").optional().default([]),
  notes: optText(1000),
  /** Round 3: plan one project only (its sales order, work orders, material requirements). */
  projectId: z.union([idSchema, z.null(), z.literal("")]).optional().transform((v) => (typeof v === "number" ? v : null)),
}).refine(
  (v) => v.includeSalesOrders || v.includeMinStock || v.includeForecast || v.manualLines.length > 0,
  { message: "Choose at least one demand source (sales orders, min stock, forecasts or manual lines)" },
);
export type MrpRunParams = z.infer<typeof mrpRunSchema>;

const lineIdList = (max: number, tooMany: string) =>
  z.array(idSchema, { error: "Select at least one line" }).min(1, "Select at least one line").max(max, tooMany)
    .refine((ids) => new Set(ids).size === ids.length, "A line was selected twice");

const lineIdsSchema = z.object({ lineIds: lineIdList(MAX_SELECT, `Select at most ${MAX_SELECT} lines`) });

// One requisition per conversion, and a requisition holds at most 100 lines (its edit / convert-to-PO limit).
const purchaseLineIdsSchema = z.object({
  lineIds: lineIdList(
    MRP_MAX_REQUISITION_LINES,
    `A requisition holds at most ${MRP_MAX_REQUISITION_LINES} lines — select fewer lines and convert the rest into a second requisition`,
  ),
});

const ignoreSchema = lineIdsSchema.extend({
  reason: z.string({ error: "Enter a reason" }).trim().min(3, "Enter a reason (at least 3 characters)").max(300, "Reason must be at most 300 characters"),
});

const cancelSchema = z.object({ reason: optText(300) });

const forecastSchema = z.object({
  itemId: idSchema,
  forecastDate: isoDate("Forecast date"),
  qty: qtySchema,
  notes: optText(300),
});

/* ───────── helpers ───────── */

const dayDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const n = (v: unknown) => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const optN = (v: unknown): number | null => (v === null || v === undefined ? null : n(v));
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function composeNotes(notes: string | null | undefined, warnings: string[]): string | null {
  const head = (notes ?? "").trim();
  if (!warnings.length) return head || null;
  return `${head ? `${head}\n\n` : ""}${MRP_WARNINGS_MARKER}\n${warnings.join("\n")}`;
}

/** Field-level visibility: stock figures need stock read, rates/values need purchase-order read. */
export function mrpVisibility(role: string) {
  return { stock: can(role, "stock", "read"), money: can(role, "purchase-orders", "read"), sales: can(role, "sales-orders", "read") };
}

/* ───────── loader: demand and supply snapshot ───────── */

/** The project a project-scoped run plans for. */
export type MrpScopeProject = { id: number; code: string; name: string; salesOrderId: number | null };

/** Figures of a calculation, recorded on its CALCULATE audit entry. */
export type MrpLoadStats = {
  countedStores: number;
  /** ACTIVE reservations of the counted stock handed to the planner. */
  reservations: number;
  /** Open material-requirement shortage lines planned as demand. */
  requirementLines: number;
  /** Issue-slip lines still on the shop floor for open work orders. */
  floorLines: number;
  /** Items with stock in held lots (left out of on hand). */
  heldItems: number;
};

export type MrpLoaded = {
  input: MrpEngineInput;
  warehouseIds: number[] | null;
  warnings: string[];
  /** Null for a company-wide run. */
  project: MrpScopeProject | null;
  stats: MrpLoadStats;
};

const CLOSED_PROJECT_STATUSES = new Set(["CANCELLED", "COMPLETED"]);
const CLOSED_JOBCARD_STATUSES = new Set(["COMPLETED", "CANCELLED"]);
const holderKey = (refType: string, refId: number) => `${refType}:${refId}`;

/**
 * The project of a project-scoped run: 404 when it does not exist, 409 when it is cancelled,
 * completed or closed. A plan books nothing, so a project on hold or not approved yet can still be
 * planned; converting the plan goes through the project gate of the documents it creates.
 */
export async function resolveMrpProject(db: DbClient, projectId: number | null | undefined): Promise<MrpScopeProject | null> {
  if (!projectId) return null;
  const p = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, code: true, name: true, status: true, closedAt: true, salesOrderId: true },
  });
  if (!p) throw new HttpError("Project not found", 404);
  if (CLOSED_PROJECT_STATUSES.has(p.status) || p.closedAt) {
    throw new HttpError(`Project ${p.code} is ${p.closedAt ? "closed" : p.status.toLowerCase()} — there is nothing left to plan`, 409);
  }
  return { id: p.id, code: p.code, name: p.name, salesOrderId: p.salesOrderId };
}

/**
 * Demand and supply snapshot for the planner.
 *
 * Round-3 netting rules:
 * - on hand counts nettable stores only (shop-floor / WIP, QC-hold and rejection stock is not
 *   available), less stock in held lots (quarantine, on hold, rejected, expired);
 * - ACTIVE reservations of the counted stock go to the planner with their holder; the plan's own
 *   demand carries holder tags (its sales order, work order, material requirement, project), so a
 *   reservation covers its own demand and the rest is netted out of on hand;
 * - open sales-order lines are due on the order's delivery date (order date when it has none);
 * - material issued to a work order's bay and not yet consumed or returned is subtracted from that
 *   work order's need; open material-requirement shortages no work order of the plan covers are
 *   demand; requisition lines count what is not on a PO yet (qty − ordered);
 * - BOMs: a project plan uses the project's own BOM of an item first, then the standard one; a
 *   company-wide plan the standard one (a project BOM only when the item has no standard BOM);
 *   under Company.requireBomApproval only APPROVED BOMs plan;
 * - a project plan (params.projectId) plans that project's sales order, work orders, material
 *   requirements and the manual lines; supply is free stock plus the project's own POs,
 *   requisitions and work orders. Min stock and forecasts are company-wide and left out.
 */
export async function loadMrpInput(db: DbClient, params: MrpRunParams, runIso: string): Promise<MrpLoaded> {
  const horizonEnd = addDaysIso(runIso, params.horizonDays);
  const runDay = dayDate(runIso);
  const endDay = dayDate(horizonEnd);
  const warnings: string[] = [];
  const project = await resolveMrpProject(db, params.projectId);
  const controls = await getControls(db);
  if (project) {
    const left = [params.includeMinStock && "min stock", params.includeForecast && "forecasts"].filter(Boolean);
    if (left.length) warnings.push(`Project plan for ${project.code}: company-wide demand (${left.join(", ")}) was left out`);
  }

  /* warehouses + on hand: nettable stores only */
  const whRows = await db.warehouse.findMany({ select: { id: true, code: true, kind: true, isActive: true }, orderBy: { id: "asc" } });
  const whById = new Map(whRows.map((w) => [w.id, w]));
  const nettableIds = whRows.filter((w) => w.isActive && isNettable(effectiveKind(w))).map((w) => w.id);
  let countedWh = nettableIds;
  let storedWh: number[] | null = null;
  if (params.warehouseIds?.length) {
    const wanted = [...new Set(params.warehouseIds)].sort((a, b) => a - b);
    if (wanted.some((id) => !whById.get(id)?.isActive)) throw new HttpError("Choose active warehouses only", 422);
    const blocked = wanted.map((id) => whById.get(id)!).filter((w) => !isNettable(effectiveKind(w)));
    if (blocked.length) {
      throw new HttpError(
        `${blocked.map((w) => w.code).join(", ")}: shop-floor, QC-hold and rejection stock is not available for planning — choose stores`,
        422,
      );
    }
    countedWh = wanted;
    storedWh = wanted;
  }
  const counted = new Set(countedWh);
  // Every nettable store: the counted ones give on hand; in a run limited to some stores the free
  // stock of the others meets floating reservations first.
  const stockRows = nettableIds.length
    ? await db.stockLedger.groupBy({ by: ["itemId", "warehouseId"], where: { warehouseId: { in: nettableIds } }, _sum: { qtyIn: true, qtyOut: true } })
    : [];
  const heldRows = nettableIds.length
    ? await db.lotMovement.groupBy({
      by: ["itemId", "warehouseId"],
      where: { warehouseId: { in: nettableIds }, lot: { is: { status: { in: [...HELD_LOT_STATUSES] } } } },
      _sum: { qtyIn: true, qtyOut: true },
    })
    : [];
  const heldAt = new Map<string, number>();
  for (const r of heldRows) if (r.warehouseId) heldAt.set(`${r.itemId}:${r.warehouseId}`, n(r._sum.qtyIn) - n(r._sum.qtyOut));
  const cells = stockRows.map((r) => {
    const physical = n(r._sum.qtyIn) - n(r._sum.qtyOut);
    const held = Math.min(Math.max(0, heldAt.get(`${r.itemId}:${r.warehouseId}`) ?? 0), Math.max(0, physical));
    return { itemId: r.itemId, warehouseId: r.warehouseId, physical, held };
  });
  const onHandRaw = new Map<number, number>();
  const heldStock = new Map<number, number>();
  for (const c of cells) {
    if (!counted.has(c.warehouseId)) continue;
    onHandRaw.set(c.itemId, (onHandRaw.get(c.itemId) ?? 0) + c.physical - c.held);
    if (c.held > 0) heldStock.set(c.itemId, mrpRound((heldStock.get(c.itemId) ?? 0) + c.held));
  }
  const onHand = new Map([...onHandRaw].map(([itemId, q]) => [itemId, mrpRound(q)]));

  /* reservations of the counted stock */
  const resRows = await db.stockReservation.findMany({
    where: { status: "ACTIVE" },
    select: { id: true, itemId: true, warehouseId: true, qty: true, consumedQty: true, refType: true, refId: true },
    orderBy: { id: "asc" },
  });
  const openRes = resRows.map((r) => ({ ...r, open: mrpRound(n(r.qty) - n(r.consumedQty)) })).filter((r) => r.open > 0);
  const spare = new Map<number, number>();
  if (storedWh) {
    const pinnedAt = new Map<string, number>();
    for (const r of openRes) if (r.warehouseId) pinnedAt.set(`${r.itemId}:${r.warehouseId}`, (pinnedAt.get(`${r.itemId}:${r.warehouseId}`) ?? 0) + r.open);
    for (const c of cells) {
      if (counted.has(c.warehouseId)) continue;
      const free = c.physical - c.held - (pinnedAt.get(`${c.itemId}:${c.warehouseId}`) ?? 0);
      if (free > 0) spare.set(c.itemId, (spare.get(c.itemId) ?? 0) + free);
    }
  }
  const kept: (typeof openRes)[number][] = [];
  for (const r of openRes) {
    if (r.warehouseId) {
      if (counted.has(r.warehouseId)) kept.push(r); // pinned elsewhere: not part of the counted stock
      continue;
    }
    const s = spare.get(r.itemId) ?? 0;
    const absorbed = Math.min(s, r.open);
    if (absorbed > 0) spare.set(r.itemId, s - absorbed);
    const left = mrpRound(r.open - absorbed);
    if (left > 0) kept.push({ ...r, open: left });
  }
  const refLabels = kept.length ? await describeRefs(kept.map((r) => ({ refType: r.refType, refId: r.refId })), db) : null;
  const reservations: MrpEngineReservation[] = kept.map((r) => {
    const key = holderKey(r.refType, r.refId);
    return {
      itemId: r.itemId,
      qty: r.open,
      holder: key,
      label: refLabels?.get(key)?.label ?? key,
      anyDemand: Boolean(project && r.refType === "PROJECT" && r.refId === project.id),
    };
  });

  /* items, vendors */
  const itemRows = await db.item.findMany({
    select: {
      id: true, code: true, name: true, type: true, isActive: true, minStock: true, maxStock: true, reorderQty: true,
      leadTimeDays: true, purchaseRate: true, standardCost: true, preferredVendorId: true, uomId: true, altUom: true, altFactor: true,
    },
  });
  const itemById = new Map(itemRows.map((i) => [i.id, i]));
  const prefIds = [...new Set(itemRows.map((i) => i.preferredVendorId).filter((x): x is number => Boolean(x)))];
  const prefParties = prefIds.length
    ? await db.party.findMany({ where: { id: { in: prefIds } }, select: { id: true, isActive: true, type: true } })
    : [];
  const vendorOk = new Set(prefParties.filter((p) => p.isActive && p.type !== "CUSTOMER").map((p) => p.id));

  const ivRows = await db.itemVendor.findMany({
    where: {
      isActive: true,
      OR: [{ validUntil: null }, { validUntil: { gte: runDay } }],
      party: { isActive: true, type: { not: "CUSTOMER" } },
    },
    select: { id: true, itemId: true, partyId: true, leadTimeDays: true, moq: true, lastRate: true, isPreferred: true },
    orderBy: { id: "asc" },
  });
  const ivByKey = new Map(ivRows.map((r) => [`${r.itemId}:${r.partyId}`, r]));
  const preferredIv = new Map<number, (typeof ivRows)[number]>();
  for (const r of ivRows) if (r.isPreferred && !preferredIv.has(r.itemId)) preferredIv.set(r.itemId, r);

  const vendorTerms = new Map<number, MrpVendorTerms>();
  const items: MrpEngineItem[] = itemRows.map((i) => {
    // Vendor: the item's preferred vendor, else the preferred item-vendor row; terms belong to that vendor.
    const pref = i.preferredVendorId && vendorOk.has(i.preferredVendorId) ? i.preferredVendorId : null;
    const row = pref ? ivByKey.get(`${i.id}:${pref}`) ?? null : preferredIv.get(i.id) ?? null;
    const vendorId = pref ?? row?.partyId ?? null;
    if (vendorId) {
      vendorTerms.set(i.id, {
        vendorId,
        leadTimeDays: row?.leadTimeDays ?? null,
        moq: row?.moq !== null && row?.moq !== undefined ? n(row.moq) : null,
        rate: row?.lastRate !== null && row?.lastRate !== undefined ? n(row.lastRate) : null,
      });
    }
    return {
      id: i.id,
      code: i.code,
      name: i.name,
      type: i.type,
      isActive: i.isActive,
      minStock: n(i.minStock),
      maxStock: optN(i.maxStock),
      reorderQty: optN(i.reorderQty),
      leadTimeDays: i.leadTimeDays,
      purchaseRate: optN(i.purchaseRate),
      standardCost: optN(i.standardCost),
      preferredVendorId: pref,
    };
  });

  /* BOMs of the plan's partition (component quantities in the component's stock unit) */
  const loadBoms = (where: Prisma.BomWhereInput) =>
    db.bom.findMany({
      where,
      select: {
        id: true, code: true, finishedItemId: true, bomType: true, projectId: true, status: true,
        items: {
          select: { itemId: true, qty: true, scrapPct: true, uomId: true, uom: { select: { code: true } }, vendorId: true, rate: true },
          orderBy: [{ sequence: "asc" }, { id: "asc" }],
        },
      },
      orderBy: { id: "asc" },
    });
  type BomRow = Awaited<ReturnType<typeof loadBoms>>[number];
  const toEngineBom = (b: BomRow): MrpEngineBom => ({
    id: b.id,
    code: b.code,
    itemId: b.finishedItemId,
    bomType: b.bomType,
    lines: b.items.map((l) => {
      const comp = itemById.get(l.itemId);
      const factor = comp ? lineToStockFactor({ uomId: l.uomId, uom: l.uom }, comp) : 1;
      return { itemId: l.itemId, qtyPerUnit: n(l.qty) * factor, scrapPct: scrapOf(l.scrapPct), vendorId: l.vendorId, rate: optN(l.rate) };
    }),
  });
  const bomRows = await loadBoms({ isActive: true });
  const bomsByItem = new Map<number, BomRow[]>();
  let unapprovedBoms = 0;
  for (const b of bomRows) {
    if (controls.requireBomApproval && b.status !== "APPROVED") {
      unapprovedBoms++;
      continue;
    }
    const list = bomsByItem.get(b.finishedItemId);
    if (list) list.push(b);
    else bomsByItem.set(b.finishedItemId, [b]);
  }
  const boms: MrpEngineBom[] = [];
  for (const list of bomsByItem.values()) {
    const own = project ? list.filter((b) => b.projectId === project.id) : [];
    const standard = list.filter((b) => b.projectId === null);
    const pick = own.length ? own : standard.length ? standard : project ? [] : list;
    boms.push(...pick.map(toEngineBom));
  }
  if (unapprovedBoms) warnings.push(`${unapprovedBoms} active BOM(s) not approved yet were not used — Company policy plans with approved BOMs only`);

  /* demand */
  const demands: MrpEngineDemand[] = [];
  const soInPlan = new Set<number>();
  if (params.includeSalesOrders) {
    if (project && !project.salesOrderId) warnings.push(`Project ${project.code} has no sales order — its work orders, material requirements and manual lines are planned`);
    const sos = project && !project.salesOrderId
      ? []
      : await db.salesOrder.findMany({
        where: { status: { in: [...OPEN_SO_STATUSES] }, ...(project?.salesOrderId ? { id: project.salesOrderId } : {}) },
        select: {
          id: true, number: true, date: true, deliveryDate: true, partyId: true,
          projects: { where: { status: { not: "CANCELLED" } }, select: { id: true }, orderBy: { id: "asc" } },
          lines: { select: { id: true, itemId: true, qty: true, qtyDispatched: true }, orderBy: { id: "asc" } },
        },
        orderBy: { id: "asc" },
      });
    if (project?.salesOrderId && !sos.length) warnings.push(`The sales order of project ${project.code} is not confirmed or processing — it was not planned`);
    // Goods sent on approval / supply challans against the order already left the store but do not
    // move qtyDispatched: count them as delivered so stock and demand are not both reduced.
    const delivered = new Map<string, number>();
    if (sos.length) {
      const dlc = await db.deliveryChallanLine.findMany({
        where: {
          itemId: { not: null },
          challan: { salesOrderId: { in: sos.map((s) => s.id) }, status: { notIn: ["DRAFT", "CANCELLED"] }, purpose: { in: ["APPROVAL", "SUPPLY"] } },
        },
        select: { itemId: true, qty: true, returnedQty: true, challan: { select: { salesOrderId: true } } },
      });
      for (const l of dlc) {
        const key = `${l.challan.salesOrderId}:${l.itemId}`;
        delivered.set(key, (delivered.get(key) ?? 0) + Math.max(0, n(l.qty) - n(l.returnedQty)));
      }
    }
    for (const so of sos) {
      soInPlan.add(so.id);
      const holders = [holderKey("SALES_ORDER", so.id), ...so.projects.map((p) => holderKey("PROJECT", p.id))];
      // Due on the promised delivery date; an order without one is due on its order date (IST day).
      const dueAt = so.deliveryDate ?? so.date;
      const due = istDayOf(dueAt) ?? isoDayOf(dueAt);
      so.lines.forEach((line, index) => {
        let open = n(line.qty) - n(line.qtyDispatched);
        const key = `${so.id}:${line.itemId}`;
        const out = delivered.get(key) ?? 0;
        if (out > 0 && open > 0) {
          const take = Math.min(open, out);
          open -= take;
          delivered.set(key, out - take);
        }
        open = mrpRound(open);
        if (open <= 0) return;
        demands.push({
          itemId: line.itemId,
          qty: open,
          date: due,
          source: "SALES_ORDER",
          ref: `${so.number} line ${index + 1}`,
          salesOrderId: so.id,
          salesOrderLineId: line.id,
          partyId: so.partyId,
          holders,
        });
      });
    }
  }
  if (params.includeForecast && !project) {
    const rows = await db.mrpForecast.findMany({
      where: { forecastDate: { gte: runDay, lte: endDay } },
      orderBy: [{ forecastDate: "asc" }, { id: "asc" }],
    });
    for (const f of rows) {
      const date = isoDayOf(f.forecastDate);
      demands.push({ itemId: f.itemId, qty: n(f.qty), date, source: "FORECAST", ref: cut(`Forecast ${date}${f.notes ? ` — ${f.notes}` : ""}`, 120) });
    }
  }
  params.manualLines.forEach((m, index) => {
    const item = itemById.get(m.itemId);
    const label = `Manual line ${index + 1}`;
    if (!item) throw new HttpError(`${label}: item not found`, 422);
    if (!item.isActive) throw new HttpError(`${label}: ${item.code} is inactive`, 422);
    if (item.type === "SERVICE") throw new HttpError(`${label}: ${item.code} is a service item and is not planned`, 422);
    if (m.date < runIso || m.date > horizonEnd) throw new HttpError(`${label}: the date must be between ${runIso} and ${horizonEnd}`, 422);
    demands.push({
      itemId: m.itemId,
      qty: m.qty,
      date: m.date,
      source: "MANUAL",
      ref: cut(m.notes ? `${label} — ${m.notes}` : label, 120),
      ...(project ? { holders: [holderKey("PROJECT", project.id)] } : {}),
    });
  });

  /* supply */
  const supplies: MrpEngineSupply[] = [];
  const itemNotes = new Map<number, string[]>();
  const note = (itemId: number, text: string) => {
    const list = itemNotes.get(itemId) ?? [];
    if (list.length < 3) list.push(text);
    itemNotes.set(itemId, list);
  };
  if (params.includeOpenPOs) {
    const poLines = await db.purchaseOrderLine.findMany({
      where: {
        po: { status: { in: [...OPEN_PO_STATUSES] } },
        // A project plan counts only what is bought for the project.
        ...(project ? { OR: [{ po: { projectId: project.id } }, { requisitionLine: { is: { requisition: { projectId: project.id } } } }] } : {}),
      },
      select: { itemId: true, qty: true, qtyReceived: true, qtyShortClosed: true, po: { select: { number: true, expectedDate: true } } },
    });
    for (const l of poLines) {
      // A short-closed quantity is not coming any more.
      const open = mrpRound(n(l.qty) - n(l.qtyReceived) - n(l.qtyShortClosed));
      if (open > 0) supplies.push({ kind: "PO", itemId: l.itemId, qty: open, date: l.po.expectedDate ? isoDayOf(l.po.expectedDate) : null, ref: l.po.number });
    }
  }
  if (params.includeRequisitions) {
    const reqLines = await db.purchaseRequisitionLine.findMany({
      where: { requisition: { status: { in: [...OPEN_REQ_STATUSES, "DRAFT"] }, ...(project ? { projectId: project.id } : {}) } },
      select: { itemId: true, qty: true, orderedQty: true, requisition: { select: { number: true, status: true, requiredBy: true } } },
    });
    let drafts = 0;
    for (const l of reqLines) {
      if (l.requisition.status === "DRAFT") {
        drafts++;
        note(l.itemId, `On draft requisition ${l.requisition.number} (${mrpRound(n(l.qty))}) — not counted until it is submitted`);
        continue;
      }
      // What is already on a PO is counted as PO supply.
      const unordered = mrpRound(n(l.qty) - n(l.orderedQty));
      if (unordered <= 0) continue;
      supplies.push({
        kind: "REQUISITION",
        itemId: l.itemId,
        qty: unordered,
        date: l.requisition.requiredBy ? isoDayOf(l.requisition.requiredBy) : null,
        ref: l.requisition.number,
      });
    }
    if (drafts) warnings.push(`${drafts} line(s) on draft requisitions are not counted as supply — submit them for approval or they will be planned again`);
  }

  /* open work orders (own-stock production only: jobwork cards make the customer's goods, not stock) */
  const jobcards = await db.jobcard.findMany({
    where: {
      status: { in: [...WIP_JOBCARD_STATUSES] }, itemId: { not: null }, transactionId: null, inwardMovementId: null,
      ...(project ? { projectId: project.id } : {}),
    },
    select: {
      id: true, number: true, itemId: true, qtyOrdered: true, qtyProduced: true, date: true, startDate: true, endDate: true, projectId: true, bomId: true,
      salesOrderLine: { select: { salesOrderId: true } },
    },
    orderBy: { id: "asc" },
  });
  const wipIds = new Set(jobcards.map((j) => j.id));
  const mrRows = await db.materialRequirement.findMany({
    where: {
      status: { in: [...OPEN_MR_STATUSES] },
      ...(project ? { OR: [{ projectId: project.id }, { jobcardId: { in: [...wipIds] } }] } : {}),
    },
    select: {
      id: true, number: true, date: true, source: true, projectId: true, jobcardId: true,
      jobcard: { select: { status: true } },
      project: { select: { salesOrderId: true } },
      lines: { where: { shortQty: { gt: 0 } }, select: { itemId: true, shortQty: true }, orderBy: { id: "asc" } },
    },
    orderBy: { id: "asc" },
  });
  const mrsOfJobcard = new Map<number, number[]>();
  for (const mr of mrRows) {
    if (mr.jobcardId && wipIds.has(mr.jobcardId)) mrsOfJobcard.set(mr.jobcardId, [...(mrsOfJobcard.get(mr.jobcardId) ?? []), mr.id]);
  }
  // A work order made for a sales-order line also uses what is reserved for that order.
  const jobHolders = (jc: { id: number; projectId: number | null; salesOrderLine: { salesOrderId: number } | null }) => [
    holderKey("JOBCARD", jc.id),
    ...(mrsOfJobcard.get(jc.id) ?? []).map((id) => holderKey("MATERIAL_REQUIREMENT", id)),
    ...(jc.salesOrderLine ? [holderKey("SALES_ORDER", jc.salesOrderLine.salesOrderId)] : []),
    ...(jc.projectId ? [holderKey("PROJECT", jc.projectId)] : []),
  ];

  const wipOrders: MrpEngineWip[] = [];
  const wipMaterials: MrpEngineWip[] = [];
  const wipIssued = new Map<number, Map<number, number>>();
  let wipBoms: MrpEngineBom[] = [];
  let floorLines = 0;
  if (params.includeWip) {
    const jcById = new Map(jobcards.map((j) => [j.id, j]));
    const batches = await db.productionBatch.findMany({
      where: {
        status: { in: [...OPEN_BATCH_STATUSES] },
        OR: [{ jobcardId: null, ...(project ? { projectId: project.id } : {}) }, { jobcardId: { in: jobcards.map((j) => j.id) } }],
      },
      select: {
        id: true, number: true, jobcardId: true, itemId: true, qtyPlanned: true, qtyProduced: true, date: true, projectId: true,
        materials: { select: { itemId: true, qtyPlanned: true, qtyConsumed: true } },
      },
      orderBy: { id: "asc" },
    });
    const batchCover = new Map<number, number>();
    for (const b of batches) {
      const remaining = Math.max(0, n(b.qtyPlanned) - n(b.qtyProduced));
      const jc = b.jobcardId ? jcById.get(b.jobcardId) : undefined;
      const ref = jc ? `${jc.number} / ${b.number}` : b.number;
      const holders = jc ? jobHolders(jc) : b.projectId ? [holderKey("PROJECT", b.projectId)] : undefined;
      for (const m of b.materials) {
        const left = mrpRound(n(m.qtyPlanned) - n(m.qtyConsumed));
        if (left > 0) wipMaterials.push({ itemId: m.itemId, qty: left, date: isoDayOf(b.date), ref, jobcardId: jc?.id ?? null, holders });
      }
      if (jc) batchCover.set(jc.id, (batchCover.get(jc.id) ?? 0) + remaining);
      else if (remaining > 0) supplies.push({ kind: "WIP", itemId: b.itemId, qty: mrpRound(remaining), date: null, ref: b.number });
    }
    for (const jc of jobcards) {
      if (!jc.itemId) continue;
      const remaining = mrpRound(n(jc.qtyOrdered) - n(jc.qtyProduced));
      if (remaining <= 0) continue;
      supplies.push({ kind: "WIP", itemId: jc.itemId, qty: remaining, date: jc.endDate ? isoDayOf(jc.endDate) : null, ref: jc.number });
      const uncovered = mrpRound(remaining - (batchCover.get(jc.id) ?? 0));
      if (uncovered > 0) {
        wipOrders.push({
          itemId: jc.itemId, qty: uncovered, date: isoDayOf(jc.startDate ?? jc.date), ref: jc.number,
          jobcardId: jc.id, bomId: jc.bomId, holders: jobHolders(jc),
        });
      }
    }
    // Material on the work order's bay (issued, not yet consumed or returned) covers its need first.
    if (jobcards.length) {
      const ids = jobcards.map((j) => j.id);
      const slipLines = await db.issueSlipLine.findMany({
        where: {
          slip: {
            status: "ISSUED",
            OR: [{ jobcardId: { in: ids } }, { jobcardId: null, materialRequirement: { is: { jobcardId: { in: ids } } } }],
          },
        },
        select: {
          itemId: true, qty: true, qtyConsumed: true, qtyReturned: true,
          slip: { select: { jobcardId: true, materialRequirement: { select: { jobcardId: true } } } },
        },
      });
      for (const l of slipLines) {
        const jcId = l.slip.jobcardId ?? l.slip.materialRequirement?.jobcardId ?? null;
        const open = mrpRound(n(l.qty) - n(l.qtyConsumed) - n(l.qtyReturned));
        if (!jcId || open <= 0) continue;
        const perItem = wipIssued.get(jcId) ?? new Map<number, number>();
        perItem.set(l.itemId, mrpRound((perItem.get(l.itemId) ?? 0) + open));
        wipIssued.set(jcId, perItem);
        floorLines++;
      }
    }
    // A work order is exploded with the BOM it was released with.
    const planned = new Set(boms.map((b) => b.id));
    const released = [...new Set(jobcards.map((j) => j.bomId).filter((id): id is number => typeof id === "number" && !planned.has(id)))];
    if (released.length) wipBoms = (await loadBoms({ id: { in: released } })).map(toEngineBom);
  }

  /* open material-requirement shortages that no work order of the plan covers */
  const requirements: MrpEngineWip[] = [];
  for (const mr of mrRows) {
    if (!mr.lines.length) continue;
    if (mr.jobcardId && (wipIds.has(mr.jobcardId) || (mr.jobcard && CLOSED_JOBCARD_STATUSES.has(mr.jobcard.status)))) continue;
    // A project BOM's planning requirement is the same need the project's sales order explodes.
    if (mr.source === "BOM_APPROVAL" && mr.project?.salesOrderId && soInPlan.has(mr.project.salesOrderId)) continue;
    const holders = [
      ...(mr.projectId ? [holderKey("PROJECT", mr.projectId)] : []),
      ...(mr.jobcardId ? [holderKey("JOBCARD", mr.jobcardId)] : []),
    ];
    for (const l of mr.lines) {
      requirements.push({ itemId: l.itemId, qty: mrpRound(n(l.shortQty)), date: isoDayOf(mr.date), ref: `${mr.number} shortage`, holders });
    }
  }

  return {
    input: {
      runDate: runIso,
      horizonDays: params.horizonDays,
      options: {
        includeMinStock: params.includeMinStock && !project,
        includeOpenPOs: params.includeOpenPOs,
        includeRequisitions: params.includeRequisitions,
        includeWip: params.includeWip,
      },
      items,
      boms,
      onHand,
      supplies,
      demands,
      wipOrders,
      wipMaterials,
      vendorTerms,
      itemNotes,
      reservations,
      wipIssued,
      wipBoms,
      requirements,
      heldStock,
    },
    warehouseIds: storedWh,
    warnings,
    project,
    stats: {
      countedStores: countedWh.length,
      reservations: reservations.length,
      requirementLines: requirements.length,
      floorLines,
      heldItems: heldStock.size,
    },
  };
}

/* ───────── create (calculate) ───────── */

/** Calculate and store a run inside the caller's transaction (also used by the demo seed). */
export async function createMrpRunTx(
  tx: Tx,
  params: MrpRunParams,
  user: Pick<SessionUser, "id" | "email">,
  now: Date = new Date(),
): Promise<{ id: number; number: string; result: MrpResult; warnings: string[] }> {
  // Numbering first: it takes SQLite's write lock, so the snapshot below is read consistently.
  const number = await nextNumber("MRP", tx, now);
  const runIso = todayISO(now);
  const project = await resolveMrpProject(tx, params.projectId);
  const run = await tx.mrpRun.create({
    data: {
      number,
      runDate: businessDay(now),
      horizonDays: params.horizonDays,
      includeSalesOrders: params.includeSalesOrders,
      // A project plan has no company-wide demand (min stock, forecasts): the run records what was applied.
      includeMinStock: params.includeMinStock && !project,
      includeForecast: params.includeForecast && !project,
      includeOpenPOs: params.includeOpenPOs,
      includeRequisitions: params.includeRequisitions,
      includeWip: params.includeWip,
      status: "DRAFT",
      notes: params.notes,
      createdById: user.id,
      projectId: project?.id ?? null,
    },
  });
  await audit(user.email, "CREATE", "MrpRun", run.id, tx, {
    userId: user.id,
    details: { number, horizonDays: params.horizonDays, project: project?.code ?? null, warehouseIds: params.warehouseIds ?? null },
  });

  const loaded = await loadMrpInput(tx, params, runIso);
  const result = computeMrp(loaded.input);
  const warnings = [...loaded.warnings, ...result.warnings];

  if (result.demands.length) {
    await tx.mrpDemand.createMany({
      data: result.demands.map((d) => ({
        runId: run.id,
        itemId: d.itemId,
        qty: d.qty,
        requiredDate: dayDate(d.requiredDate),
        source: d.source,
        sourceRef: cut(d.sourceRef, 190),
        salesOrderId: d.salesOrderId,
        salesOrderLineId: d.salesOrderLineId,
        remarks: d.remarks ? cut(d.remarks, 500) : null,
      })),
    });
  }
  if (result.lines.length) {
    await tx.mrpLine.createMany({
      data: result.lines.map((l) => {
        const remarks = [...l.remarks];
        if (l.pegCount > l.pegging.length) remarks.push(`Pegging lists the first ${l.pegging.length} of ${l.pegCount} demand sources`);
        return {
          runId: run.id,
          itemId: l.itemId,
          level: l.level,
          action: l.action,
          grossRequirement: l.grossRequirement,
          onHand: l.onHand,
          reservedQty: l.reservedQty,
          scheduledReceipts: l.scheduledReceipts,
          poQty: l.poQty,
          requisitionQty: l.requisitionQty,
          wipQty: l.wipQty,
          safetyStock: l.safetyStock,
          netRequirement: l.netRequirement,
          plannedQty: l.plannedQty,
          rate: l.rate,
          requiredDate: dayDate(l.requiredDate),
          orderDate: dayDate(l.orderDate),
          leadTimeDays: l.leadTimeDays,
          isLate: l.isLate,
          vendorId: l.vendorId,
          bomId: l.bomId,
          pegging: JSON.stringify(l.pegging),
          status: "OPEN" as const,
          remarks: remarks.length ? cut(remarks.join("; "), 1000) : null,
        };
      }),
    });
  }

  const claim = await tx.mrpRun.updateMany({
    where: { id: run.id, status: "DRAFT" },
    data: {
      status: "COMPLETED",
      completedAt: new Date(),
      warehouseIds: loaded.warehouseIds ? JSON.stringify(loaded.warehouseIds) : null,
      demandCount: result.counts.demandCount,
      lineCount: result.counts.lineCount,
      purchaseCount: result.counts.purchaseCount,
      makeCount: result.counts.makeCount,
      shortageCount: result.counts.shortageCount,
      lateCount: result.counts.lateCount,
      purchaseValue: result.counts.purchaseValue,
      notes: composeNotes(params.notes, warnings),
    },
  });
  if (claim.count !== 1) throw new HttpError("The run changed while it was being calculated — try again", 409);
  await audit(user.email, "CALCULATE", "MrpRun", run.id, tx, {
    userId: user.id,
    details: {
      ...result.counts,
      project: project?.code ?? null,
      reservedNetted: mrpRound(result.lines.reduce((s, l) => s + l.reservedQty, 0)),
      ...loaded.stats,
      warnings: warnings.length,
    },
  });
  return { id: run.id, number, result, warnings };
}

export async function createMrpRun(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write")) return bad(`Your role (${user.role}) cannot run MRP`, 403);
  const params = parseBody(mrpRunSchema, body);
  if (params.projectId && !can(user.role, "pm", "read")) return bad(`Your role (${user.role}) cannot see projects — run a company-wide plan`, 403);
  const created = await prisma.$transaction((tx) => createMrpRunTx(tx, params, user), RUN_TX);
  return ok({ id: created.id, number: created.number, counts: created.result.counts, warnings: created.warnings }, 201);
}

/* ───────── read ───────── */

export type MrpRunRow = {
  id: number;
  number: string;
  runDate: string;
  horizonDays: number;
  status: string;
  demandCount: number;
  lineCount: number;
  purchaseCount: number;
  makeCount: number;
  shortageCount: number;
  lateCount: number;
  purchaseValue: number | null;
  convertedCount: number;
  createdBy: string | null;
  createdAt: string;
  sources: string;
  /** Round 3: the project a project-scoped run plans (null = company-wide). */
  project: { id: number; code: string } | null;
};

function sourceSummary(r: { includeSalesOrders: boolean; includeMinStock: boolean; includeForecast: boolean }, manual: boolean): string {
  return [r.includeSalesOrders && "Sales orders", r.includeMinStock && "Min stock", r.includeForecast && "Forecast", manual && "Manual"]
    .filter(Boolean)
    .join(", ");
}

export async function listMrpRunRows(user: SessionUser, take = 300): Promise<MrpRunRow[]> {
  const vis = mrpVisibility(user.role);
  const runs = await prisma.mrpRun.findMany({ orderBy: { id: "desc" }, take, include: { project: { select: { id: true, code: true } } } });
  const ids = runs.map((r) => r.id);
  const [converted, manual] = ids.length
    ? await Promise.all([
      prisma.mrpLine.groupBy({ by: ["runId"], where: { runId: { in: ids }, status: "CONVERTED" }, _count: { _all: true } }),
      prisma.mrpDemand.groupBy({ by: ["runId"], where: { runId: { in: ids }, source: "MANUAL" }, _count: { _all: true } }),
    ])
    : [[], []];
  const convertedBy = new Map(converted.map((c) => [c.runId, c._count._all]));
  const manualBy = new Set(manual.map((m) => m.runId));
  const userIds = [...new Set(runs.map((r) => r.createdById).filter((x): x is number => Boolean(x)))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(users.map((u) => [u.id, u.name]));
  return runs.map((r) => ({
    id: r.id,
    number: r.number,
    runDate: r.runDate.toISOString(),
    horizonDays: r.horizonDays,
    status: r.status,
    demandCount: r.demandCount,
    lineCount: r.lineCount,
    purchaseCount: r.purchaseCount,
    makeCount: r.makeCount,
    shortageCount: r.shortageCount,
    lateCount: r.lateCount,
    purchaseValue: vis.money ? n(r.purchaseValue) : null,
    convertedCount: convertedBy.get(r.id) ?? 0,
    createdBy: r.createdById ? nameOf.get(r.createdById) ?? null : null,
    createdAt: r.createdAt.toISOString(),
    sources: sourceSummary(r, manualBy.has(r.id)),
    project: r.project ? { id: r.project.id, code: r.project.code } : null,
  }));
}

/** Runs whose plans overlap a run's scope: a company-wide run overlaps every run; a project run company-wide runs and its own project's. */
function overlappingScope(projectId: number | null): Prisma.MrpRunWhereInput {
  return projectId === null ? {} : { OR: [{ projectId: null }, { projectId }] };
}

export type MrpDocRef = { id: number; number: string; status: string };

export type MrpLineView = {
  id: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  itemType: string;
  itemActive: boolean;
  uom: string | null;
  level: number;
  action: "PURCHASE" | "MAKE";
  isKit: boolean;
  bomId: number | null;
  bomCode: string | null;
  grossRequirement: number;
  onHand: number | null;
  /** Round 3: stock reserved for demand outside the plan, netted out of onHand (stock visibility). */
  reservedQty: number | null;
  scheduledReceipts: number | null;
  poQty: number | null;
  requisitionQty: number | null;
  wipQty: number | null;
  safetyStock: number | null;
  netRequirement: number;
  plannedQty: number;
  rate: number | null;
  value: number | null;
  requiredDate: string;
  orderDate: string | null;
  leadTimeDays: number;
  isLate: boolean;
  vendorId: number | null;
  vendorName: string | null;
  status: "OPEN" | "CONVERTED" | "IGNORED";
  ignoreReason: string | null;
  requisition: MrpDocRef | null;
  purchaseOrder: MrpDocRef | null;
  jobcard: MrpDocRef | null;
  productionBatch: MrpDocRef | null;
  pegging: MrpPeg[];
  remarks: string | null;
};

export type MrpDemandView = {
  id: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  qty: number;
  requiredDate: string;
  source: string;
  sourceRef: string | null;
  salesOrderId: number | null;
  remarks: string | null;
};

export type MrpRunDetail = {
  id: number;
  number: string;
  status: "DRAFT" | "COMPLETED" | "FIRMED" | "CANCELLED";
  runDate: string;
  horizonDays: number;
  horizonEnd: string;
  includeSalesOrders: boolean;
  includeMinStock: boolean;
  includeForecast: boolean;
  includeOpenPOs: boolean;
  includeRequisitions: boolean;
  includeWip: boolean;
  warehouses: { id: number; code: string; name: string }[] | null;
  /** Round 3: the project a project-scoped run plans (null = company-wide). */
  project: { id: number; code: string; name: string; status: string } | null;
  /** Round 3: total stock netted out of on hand because it is reserved for other demand (stock visibility). */
  reservedNetted: number | null;
  counts: { demandCount: number; lineCount: number; purchaseCount: number; makeCount: number; shortageCount: number; lateCount: number; purchaseValue: number | null };
  notes: string;
  warnings: string[];
  completedAt: string | null;
  firmedAt: string | null;
  firmedBy: string | null;
  cancelledAt: string | null;
  createdBy: string | null;
  createdAt: string;
  newerRun: { id: number; number: string } | null;
  visibility: { stock: boolean; money: boolean; sales: boolean };
  demands: MrpDemandView[];
  lines: MrpLineView[];
};

export async function getMrpRunDetail(id: number, user: SessionUser): Promise<MrpRunDetail | null> {
  const vis = mrpVisibility(user.role);
  const run = await prisma.mrpRun.findUnique({
    where: { id },
    include: {
      project: { select: { id: true, code: true, name: true, status: true } },
      demands: {
        orderBy: [{ requiredDate: "asc" }, { id: "asc" }],
        include: { item: { select: { id: true, code: true, name: true, uom: { select: { code: true } } } } },
      },
      lines: {
        orderBy: [{ level: "asc" }, { id: "asc" }],
        include: {
          item: { select: { id: true, code: true, name: true, type: true, isActive: true, uom: { select: { code: true } } } },
          vendor: { select: { id: true, name: true } },
          bom: { select: { id: true, code: true, bomType: true } },
          requisition: { select: { id: true, number: true, status: true } },
          purchaseOrder: { select: { id: true, number: true, status: true } },
          jobcard: { select: { id: true, number: true, status: true } },
          productionBatch: { select: { id: true, number: true, status: true } },
        },
      },
    },
  });
  if (!run) return null;
  const userIds = [run.createdById, run.firmedById].filter((x): x is number => Boolean(x));
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(users.map((u) => [u.id, u.name]));
  const whIds = parseWarehouseIds(run.warehouseIds);
  const warehouses = whIds
    ? await prisma.warehouse.findMany({ where: { id: { in: whIds } }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } })
    : null;
  const newerRun = await prisma.mrpRun.findFirst({
    where: { id: { gt: run.id }, status: { in: ["COMPLETED", "FIRMED"] }, ...overlappingScope(run.projectId) },
    orderBy: { id: "desc" },
    select: { id: true, number: true },
  });
  const { notes, warnings } = splitRunNotes(run.notes);
  const runIso = isoDayOf(run.runDate);
  const stockN = (v: unknown) => (vis.stock ? n(v) : null);

  return {
    id: run.id,
    number: run.number,
    status: run.status,
    runDate: runIso,
    horizonDays: run.horizonDays,
    horizonEnd: addDaysIso(runIso, run.horizonDays),
    includeSalesOrders: run.includeSalesOrders,
    includeMinStock: run.includeMinStock,
    includeForecast: run.includeForecast,
    includeOpenPOs: run.includeOpenPOs,
    includeRequisitions: run.includeRequisitions,
    includeWip: run.includeWip,
    warehouses,
    project: run.project,
    reservedNetted: vis.stock ? mrpRound(run.lines.reduce((s, l) => s + n(l.reservedQty), 0)) : null,
    counts: {
      demandCount: run.demandCount,
      lineCount: run.lineCount,
      purchaseCount: run.purchaseCount,
      makeCount: run.makeCount,
      shortageCount: run.shortageCount,
      lateCount: run.lateCount,
      purchaseValue: vis.money ? n(run.purchaseValue) : null,
    },
    notes,
    warnings,
    completedAt: run.completedAt?.toISOString() ?? null,
    firmedAt: run.firmedAt?.toISOString() ?? null,
    firmedBy: run.firmedById ? nameOf.get(run.firmedById) ?? null : null,
    cancelledAt: run.cancelledAt?.toISOString() ?? null,
    createdBy: run.createdById ? nameOf.get(run.createdById) ?? null : null,
    createdAt: run.createdAt.toISOString(),
    newerRun,
    visibility: vis,
    demands: run.demands.map((d) => ({
      id: d.id,
      itemId: d.itemId,
      itemCode: d.item.code,
      itemName: d.item.name,
      uom: d.item.uom?.code ?? null,
      qty: n(d.qty),
      requiredDate: isoDayOf(d.requiredDate),
      source: d.source,
      sourceRef: d.sourceRef,
      salesOrderId: vis.sales ? d.salesOrderId : null,
      remarks: d.remarks,
    })),
    lines: run.lines.map((l) => {
      const rate = vis.money && l.rate !== null ? n(l.rate) : null;
      const pegging = parsePegging(l.pegging).map((p) => ({
        ...p,
        partyId: null,
        salesOrderId: vis.sales ? p.salesOrderId ?? null : null,
      }));
      return {
        id: l.id,
        itemId: l.itemId,
        itemCode: l.item.code,
        itemName: l.item.name,
        itemType: l.item.type,
        itemActive: l.item.isActive,
        uom: l.item.uom?.code ?? null,
        level: l.level,
        action: l.action,
        isKit: l.bom?.bomType === "KIT",
        bomId: l.bomId,
        bomCode: l.bom?.code ?? null,
        grossRequirement: n(l.grossRequirement),
        onHand: stockN(l.onHand),
        reservedQty: stockN(l.reservedQty),
        scheduledReceipts: stockN(l.scheduledReceipts),
        poQty: stockN(l.poQty),
        requisitionQty: stockN(l.requisitionQty),
        wipQty: stockN(l.wipQty),
        safetyStock: stockN(l.safetyStock),
        netRequirement: n(l.netRequirement),
        plannedQty: n(l.plannedQty),
        rate,
        value: rate !== null ? mrpRound(rate * n(l.plannedQty), 2) : null,
        requiredDate: isoDayOf(l.requiredDate),
        orderDate: l.orderDate ? isoDayOf(l.orderDate) : null,
        leadTimeDays: l.leadTimeDays,
        isLate: l.isLate,
        vendorId: l.vendorId,
        vendorName: l.vendor?.name ?? null,
        status: l.status,
        ignoreReason: l.ignoreReason,
        requisition: l.requisition,
        purchaseOrder: l.purchaseOrder,
        jobcard: l.jobcard,
        productionBatch: l.productionBatch,
        pegging,
        remarks: l.remarks,
      };
    }),
  };
}

export async function listMrpRuns(user: SessionUser): Promise<Response> {
  return ok(await listMrpRunRows(user));
}

export async function getMrpRun(id: number, user: SessionUser): Promise<Response> {
  const detail = await getMrpRunDetail(id, user);
  if (!detail) return bad("MRP run not found", 404);
  return ok(detail);
}

/* ───────── line actions ───────── */

type RunHead = { id: number; number: string; status: string; projectId: number | null };

async function lockRun(tx: Tx, id: number, verb: string): Promise<RunHead> {
  const run = await tx.mrpRun.findUnique({ where: { id }, select: { id: true, number: true, status: true, projectId: true } });
  if (!run) throw new HttpError("MRP run not found", 404);
  if (!isRunActionable(run.status)) {
    throw new HttpError(`Lines can be ${verb} only on a calculated plan (${run.number} is ${run.status.toLowerCase()})`, 409);
  }
  return run;
}

/**
 * Converting from an older plan would order what a newer plan already covers: 409 while a newer
 * COMPLETED / FIRMED run of an overlapping scope exists (company-wide runs overlap every run; two
 * project runs overlap when they plan the same project).
 */
async function assertLatestPlan(tx: Tx, run: RunHead): Promise<void> {
  const newer = await tx.mrpRun.findFirst({
    where: { id: { gt: run.id }, status: { in: ["COMPLETED", "FIRMED"] }, ...overlappingScope(run.projectId) },
    orderBy: { id: "desc" },
    select: { number: true },
  });
  if (newer) {
    throw new HttpError(`A newer plan ${newer.number} exists — convert from the latest plan, or cancel ${newer.number} first`, 409);
  }
}

async function firmRun(tx: Tx, run: RunHead, user: SessionUser): Promise<void> {
  if (run.status !== "COMPLETED") return;
  if (!canRunTransition(run.status, "FIRMED")) return;
  const res = await tx.mrpRun.updateMany({
    where: { id: run.id, status: "COMPLETED" },
    data: { status: "FIRMED", firmedAt: new Date(), firmedById: user.id },
  });
  if (res.count === 1) {
    await audit(user.email, "FIRM", "MrpRun", run.id, tx, { userId: user.id, details: { number: run.number, from: "COMPLETED", to: "FIRMED", projectId: run.projectId } });
  }
}

const lineInclude = {
  item: { select: { id: true, code: true, name: true, type: true, isActive: true, purchaseRate: true, standardCost: true, preferredVendorId: true } },
  bom: { select: { id: true, code: true, bomType: true, isActive: true, finishedItemId: true } },
} as const;

async function selectedLines(tx: Tx, runId: number, lineIds: number[]) {
  const lines = await tx.mrpLine.findMany({ where: { id: { in: lineIds }, runId }, include: lineInclude, orderBy: { id: "asc" } });
  if (lines.length !== lineIds.length) throw new HttpError("Some selected lines do not belong to this MRP run", 422);
  return lines;
}

function assertOpen(line: { status: string; item: { code: string } }): void {
  if (line.status !== "OPEN") throw new HttpError(`${line.item.code} is already ${line.status.toLowerCase()}`, 409);
}

/** Selected PURCHASE lines → ONE draft purchase requisition. */
export async function convertPurchaseLines(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write") || !can(user.role, "requisitions", "write")) {
    return bad(`Your role (${user.role}) cannot raise purchase requisitions from MRP`, 403);
  }
  const { lineIds } = parseBody(purchaseLineIdsSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, id, "converted");
    await assertLatestPlan(tx, run);
    // A project plan's requisition is booked to the project: the project must take work.
    const project = await assertProjectExecutable(run.projectId, tx, "raise a requisition for it");
    const lines = await selectedLines(tx, id, lineIds);
    for (const l of lines) {
      if (l.action !== "PURCHASE") throw new HttpError(`${l.item.code} is a make line — create a jobcard for it instead`, 422);
      assertOpen(l);
      if (!(n(l.plannedQty) > 0)) throw new HttpError(`${l.item.code} is covered by stock and open orders — nothing to order`, 422);
      if (!l.item.isActive) throw new HttpError(`${l.item.code} is inactive — activate it before ordering`, 422);
      if (l.item.type === "SERVICE") throw new HttpError(`${l.item.code} is a service item`, 422);
    }
    const vendorIds = [...new Set(lines.flatMap((l) => [l.vendorId, l.item.preferredVendorId]).filter((x): x is number => Boolean(x)))];
    const vendors = vendorIds.length
      ? await tx.party.findMany({ where: { id: { in: vendorIds } }, select: { id: true, isActive: true, type: true } })
      : [];
    const vendorOk = new Set(vendors.filter((v) => v.isActive && v.type !== "CUSTOMER").map((v) => v.id));

    const date = businessDay();
    const earliest = lines.map((l) => l.requiredDate.getTime()).reduce((a, b) => Math.min(a, b));
    const requiredBy = new Date(Math.max(earliest, date.getTime()));
    let departmentId: number | null = null;
    if (user.departmentId) {
      const dept = await tx.department.findFirst({ where: { id: user.departmentId, isActive: true }, select: { id: true } });
      departmentId = dept?.id ?? null;
    }
    const anyLate = lines.some((l) => l.isLate);
    const number = await nextNumber("REQ", tx);
    const ordered = [...lines].sort((a, b) => a.item.code.localeCompare(b.item.code));
    const req = await tx.purchaseRequisition.create({
      data: {
        number,
        date,
        requiredBy,
        departmentId,
        requestedById: user.id,
        priority: anyLate ? "HIGH" : "MEDIUM",
        purpose: `MRP ${run.number} — planned purchase${project ? ` for project ${project.code}` : ""}`,
        status: "DRAFT",
        source: "MRP",
        projectId: project?.id ?? null,
        lines: {
          create: ordered.map((l) => {
            const est = n(l.item.purchaseRate) || n(l.item.standardCost) || n(l.rate);
            const vendorId = l.vendorId && vendorOk.has(l.vendorId)
              ? l.vendorId
              : l.item.preferredVendorId && vendorOk.has(l.item.preferredVendorId) ? l.item.preferredVendorId : null;
            return {
              itemId: l.itemId,
              qty: mrpRound(n(l.plannedQty)),
              estRate: est > 0 ? mrpRound(est, 2) : null,
              vendorId,
              remarks: cut(`MRP ${run.number} · need by ${isoDayOf(l.requiredDate)}${l.isLate ? " · LATE" : ""}`, 300),
            };
          }),
        },
      },
    });
    const claim = await tx.mrpLine.updateMany({
      where: { id: { in: lineIds }, runId: id, status: "OPEN" },
      data: { status: "CONVERTED", requisitionId: req.id },
    });
    if (claim.count !== lineIds.length) throw new HttpError("Some lines changed while converting — refresh and try again", 409);
    await firmRun(tx, run, user);
    await audit(user.email, "CREATE", "PurchaseRequisition", req.id, tx, {
      userId: user.id,
      details: { source: "MRP", mrpRun: run.number, project: project?.code ?? null, lines: lines.length },
    });
    await audit(user.email, "CONVERT_PURCHASE", "MrpRun", id, tx, {
      userId: user.id,
      details: { requisition: number, lineIds, project: project?.code ?? null },
    });
    return { requisitionId: req.id, number, lineCount: lines.length };
  });
  return ok(result, 201);
}

/** Message of a failed nested call, sanitised the way the API would return it (errorResponse logs unexpected errors). */
async function failureMessage(e: unknown, fallback: string): Promise<string> {
  const mapped = (await errorResponse(e).json().catch(() => null)) as { error?: unknown } | null;
  return typeof mapped?.error === "string" ? mapped.error : fallback;
}

export type MrpCreatedJobcard = {
  lineId: number;
  jobcardId: number;
  number: string;
  itemCode: string;
  /** Operations created from the item's routing (0 when it has none). */
  operations: number;
  /** Why the routing could not be applied (the jobcard was still created). */
  routingError: string | null;
};

/**
 * Selected MAKE lines → one draft jobcard each (kits are assembled, never jobcards). The jobcard is
 * created through createDoc("jobcards"); its operations come from the item's routing through the
 * routing module (work centers, routing links and planned dates, as "Apply routing" on the jobcard).
 */
export async function convertMakeLines(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write") || !canCreateJobcard(user.role)) {
    return bad(`Your role (${user.role}) cannot create jobcards from MRP`, 403);
  }
  const { lineIds } = parseBody(lineIdsSchema, body);

  // Claim the lines first so two planners cannot create duplicate jobcards for the same line.
  const claimed = await prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, id, "converted");
    await assertLatestPlan(tx, run);
    const lines = await selectedLines(tx, id, lineIds);
    for (const l of lines) {
      if (l.action !== "MAKE") throw new HttpError(`${l.item.code} is a purchase line — raise a requisition for it instead`, 422);
      assertOpen(l);
      if (l.bom?.bomType === "KIT") throw new HttpError(`${l.item.code} is a kit — it is assembled from its components, no jobcard is created`, 422);
      if (!(n(l.plannedQty) > 0)) throw new HttpError(`${l.item.code} is covered by stock and open work — nothing to make`, 422);
      if (!l.item.isActive) throw new HttpError(`${l.item.code} is inactive — activate it before planning production`, 422);
      if (!l.bom || !l.bom.isActive || l.bom.finishedItemId !== l.itemId) {
        throw new HttpError(`${l.item.code}: its BOM is no longer active — re-run MRP`, 422);
      }
    }
    const res = await tx.mrpLine.updateMany({ where: { id: { in: lineIds }, runId: id, status: "OPEN" }, data: { status: "CONVERTED" } });
    if (res.count !== lineIds.length) throw new HttpError("Some lines changed while converting — refresh and try again", 409);
    return { run, lines };
  });

  const { createDoc } = await import("./documents");
  const { applyRoutingTx } = await import("./routing");
  // Routes that apply to a line: the route of its own BOM, else the item's default route (no BOM).
  const routes = new Set(
    (await prisma.routingOperation.findMany({
      where: { itemId: { in: [...new Set(claimed.lines.map((l) => l.itemId))] }, isActive: true },
      select: { itemId: true, bomId: true },
      distinct: ["itemId", "bomId"],
    })).map((r) => `${r.itemId}:${r.bomId ?? ""}`),
  );
  const hasRoute = (l: { itemId: number; bomId: number | null }) => routes.has(`${l.itemId}:${l.bomId ?? ""}`) || routes.has(`${l.itemId}:`);
  const todayIso = todayISO();
  const created: MrpCreatedJobcard[] = [];
  const failed: { lineId: number; itemCode: string; error: string }[] = [];

  for (const line of claimed.lines) {
    const qty = mrpRound(n(line.plannedQty));
    const requiredIso = isoDayOf(line.requiredDate);
    const orderIso = line.orderDate ? isoDayOf(line.orderDate) : requiredIso;
    const startIso = orderIso > todayIso ? orderIso : todayIso;
    const endIso = requiredIso > startIso ? requiredIso : startIso;
    const soPegs = parsePegging(line.pegging).filter((p) => p.source === "SALES_ORDER" && p.partyId);
    const parties = [...new Set(soPegs.map((p) => p.partyId as number))];
    const jobBody: Record<string, unknown> = {
      itemId: line.itemId,
      itemDescription: cut(`${line.item.code} — ${line.item.name}`, 200),
      qtyOrdered: qty,
      priority: line.isLate ? "HIGH" : "MEDIUM",
      startDate: startIso,
      endDate: endIso,
      bomId: line.bomId,
      remarks: cut(`MRP ${claimed.run.number} — planned order, need by ${requiredIso}${line.isLate ? " (late)" : ""}`, 300),
    };
    if (parties.length === 1) jobBody.partyId = parties[0];
    if (claimed.run.projectId) {
      // A project plan's work order belongs to the project. MRP already netted the project's open
      // work orders, so a second one for the same BOM is a planned split lot (managers only).
      jobBody.projectId = claimed.run.projectId;
      jobBody.allowDuplicate = true;
    }

    let jobcardId: number | null = null;
    let error = "The jobcard could not be created";
    try {
      const res = await createDoc("jobcards", jobBody, user);
      const json = (await res.json()) as { id?: unknown; error?: unknown };
      const newId = posInt(json.id);
      if (res.ok && newId) jobcardId = newId;
      else if (typeof json.error === "string") error = json.error;
    } catch (e) {
      error = await failureMessage(e, error);
    }

    if (!jobcardId) {
      await prisma.mrpLine.updateMany({ where: { id: line.id, status: "CONVERTED", jobcardId: null }, data: { status: "OPEN" } });
      failed.push({ lineId: line.id, itemCode: line.item.code, error });
      continue;
    }
    const newJobcardId = jobcardId;
    // Link only the claimed line (still without a jobcard); it is CONVERTED whatever happened to it meanwhile.
    const linked = await prisma.$transaction(async (tx) => {
      const link = await tx.mrpLine.updateMany({
        where: { id: line.id, runId: id, jobcardId: null },
        data: { status: "CONVERTED", jobcardId: newJobcardId, ignoreReason: null },
      });
      const jc = await tx.jobcard.findUnique({ where: { id: newJobcardId }, select: { number: true } });
      if (link.count !== 1) return { ok: false as const, number: jc?.number ?? `#${newJobcardId}` };
      await tx.jobcardNote.create({
        data: { jobcardId: newJobcardId, kind: "COMMENT", authorId: user.id, body: `Planned by MRP ${claimed.run.number} for ${qty} unit(s), need by ${requiredIso}` },
      });
      return { ok: true as const, number: jc?.number ?? "" };
    });
    if (!linked.ok) {
      failed.push({ lineId: line.id, itemCode: line.item.code, error: `The line was linked to another jobcard meanwhile — cancel ${linked.number} if it is not needed` });
      continue;
    }

    // Operations from the item's routing; a routing problem never undoes the jobcard.
    let operations = 0;
    let routingError: string | null = null;
    if (hasRoute(line)) {
      try {
        const applied = await prisma.$transaction(
          (tx) => applyRoutingTx(tx, newJobcardId, { bomId: line.bomId ?? undefined, mode: "replace", schedule: true }, { id: user.id, email: user.email }),
          { timeout: 20_000, maxWait: 10_000 },
        );
        operations = applied.created;
      } catch (e) {
        routingError = await failureMessage(e, "The routing could not be applied");
      }
    }
    created.push({ lineId: line.id, jobcardId: newJobcardId, number: linked.number, itemCode: line.item.code, operations, routingError });
  }

  if (!created.length) return bad(`No jobcard was created — ${failed[0]?.itemCode}: ${failed[0]?.error}`, 422);
  await prisma.$transaction(async (tx) => {
    const run = await tx.mrpRun.findUnique({ where: { id }, select: { id: true, number: true, status: true, projectId: true } });
    if (run) await firmRun(tx, run, user);
    await audit(user.email, "CONVERT_MAKE", "MrpRun", id, tx, {
      userId: user.id,
      details: { jobcards: created.map((c) => c.number), failed: failed.map((f) => f.itemCode), projectId: claimed.run.projectId },
    });
  });
  return ok({ jobcards: created, failed }, 201);
}

export async function ignoreLines(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write")) return bad(`Your role (${user.role}) cannot change MRP lines`, 403);
  const { lineIds, reason } = parseBody(ignoreSchema, body);
  const count = await prisma.$transaction(async (tx) => {
    await lockRun(tx, id, "ignored");
    const lines = await selectedLines(tx, id, lineIds);
    lines.forEach(assertOpen);
    const res = await tx.mrpLine.updateMany({ where: { id: { in: lineIds }, runId: id, status: "OPEN" }, data: { status: "IGNORED", ignoreReason: reason } });
    if (res.count !== lineIds.length) throw new HttpError("Some lines changed — refresh and try again", 409);
    await audit(user.email, "IGNORE_LINES", "MrpRun", id, tx, {
      userId: user.id,
      details: { lineIds, items: lines.map((l) => l.item.code), reason },
    });
    return res.count;
  });
  return ok({ ignored: count });
}

/** Ignored lines (or converted lines whose document was deleted) back to OPEN. */
export async function reopenLines(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write")) return bad(`Your role (${user.role}) cannot change MRP lines`, 403);
  const { lineIds } = parseBody(lineIdsSchema, body);
  const count = await prisma.$transaction(async (tx) => {
    await lockRun(tx, id, "reopened");
    const lines = await selectedLines(tx, id, lineIds);
    for (const l of lines) {
      if (l.status === "OPEN") throw new HttpError(`${l.item.code} is already open`, 409);
      if (l.status === "CONVERTED" && (l.requisitionId || l.purchaseOrderId || l.jobcardId || l.productionBatchId)) {
        throw new HttpError(`${l.item.code} was already converted — cancel that document and re-run MRP instead`, 409);
      }
    }
    const res = await tx.mrpLine.updateMany({
      where: {
        id: { in: lineIds },
        runId: id,
        OR: [
          { status: "IGNORED" },
          { status: "CONVERTED", requisitionId: null, purchaseOrderId: null, jobcardId: null, productionBatchId: null },
        ],
      },
      data: { status: "OPEN", ignoreReason: null },
    });
    if (res.count !== lineIds.length) throw new HttpError("Some lines changed — refresh and try again", 409);
    await audit(user.email, "REOPEN_LINES", "MrpRun", id, tx, {
      userId: user.id,
      details: { lineIds, items: lines.map((l) => l.item.code), from: [...new Set(lines.map((l) => l.status))] },
    });
    return res.count;
  });
  return ok({ reopened: count });
}

export async function cancelRun(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write")) return bad(`Your role (${user.role}) cannot cancel MRP runs`, 403);
  const { reason } = parseBody(cancelSchema, body);
  await prisma.$transaction(async (tx) => {
    const run = await tx.mrpRun.findUnique({ where: { id }, select: { id: true, number: true, status: true, notes: true } });
    if (!run) throw new HttpError("MRP run not found", 404);
    if (!canRunTransition(run.status, "CANCELLED")) throw new HttpError(`${run.number} is already ${run.status.toLowerCase()}`, 409);
    const parts = splitRunNotes(run.notes);
    const line = `Cancelled on ${todayISO()} by ${user.name}${reason ? `: ${reason}` : ""}`;
    const res = await tx.mrpRun.updateMany({
      where: { id, status: run.status },
      data: { status: "CANCELLED", cancelledAt: new Date(), notes: composeNotes([parts.notes, line].filter(Boolean).join("\n"), parts.warnings) },
    });
    if (res.count !== 1) throw new HttpError("The run changed — refresh and try again", 409);
    await audit(user.email, "CANCEL", "MrpRun", id, tx, { userId: user.id, details: { number: run.number, from: run.status, reason } });
  });
  return ok({ ok: true });
}

export async function mrpRunAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  switch (action) {
    case "convert-purchase":
      return convertPurchaseLines(id, body, user);
    case "convert-make":
      return convertMakeLines(id, body, user);
    case "ignore":
      return ignoreLines(id, body, user);
    case "reopen":
      return reopenLines(id, body, user);
    case "cancel":
      return cancelRun(id, body, user);
    default:
      return bad("Unknown MRP action", 404);
  }
}

/* ───────── forecasts ───────── */

export type MrpForecastRow = {
  id: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  forecastDate: string;
  qty: number;
  notes: string | null;
};

export async function listForecastRows(filter: { from?: string | null; to?: string | null; itemId?: number | null } = {}): Promise<MrpForecastRow[]> {
  const where: Prisma.MrpForecastWhereInput = {};
  const range: Prisma.DateTimeFilter = {};
  if (filter.from && isIsoDay(filter.from)) range.gte = dayDate(filter.from);
  if (filter.to && isIsoDay(filter.to)) range.lte = dayDate(filter.to);
  if (range.gte || range.lte) where.forecastDate = range;
  if (filter.itemId) where.itemId = filter.itemId;
  const rows = await prisma.mrpForecast.findMany({
    where,
    orderBy: [{ forecastDate: "asc" }, { id: "asc" }],
    take: 1000,
    include: { item: { select: { code: true, name: true, uom: { select: { code: true } } } } },
  });
  return rows.map((r) => ({
    id: r.id,
    itemId: r.itemId,
    itemCode: r.item.code,
    itemName: r.item.name,
    uom: r.item.uom?.code ?? null,
    forecastDate: isoDayOf(r.forecastDate),
    qty: n(r.qty),
    notes: r.notes,
  }));
}

async function validForecast(tx: DbClient, body: Record<string, unknown>) {
  const data = parseBody(forecastSchema, body);
  const item = await tx.item.findUnique({ where: { id: data.itemId }, select: { code: true, isActive: true, type: true } });
  if (!item) throw new HttpError("Item not found", 422);
  if (!item.isActive) throw new HttpError(`${item.code} is inactive`, 422);
  if (item.type === "SERVICE") throw new HttpError(`${item.code} is a service item and is not planned`, 422);
  const today = todayISO();
  const last = addDaysIso(today, MRP_MAX_HORIZON_DAYS);
  if (data.forecastDate < today || data.forecastDate > last) {
    throw new HttpError(`Forecast date must be between ${today} and ${last}`, 422);
  }
  return data;
}

export async function listForecasts(query: URLSearchParams): Promise<Response> {
  return ok(await listForecastRows({ from: query.get("from"), to: query.get("to"), itemId: posInt(query.get("itemId")) }));
}

export async function createForecast(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write")) return bad(`Your role (${user.role}) cannot edit forecasts`, 403);
  const row = await prisma.$transaction(async (tx) => {
    const data = await validForecast(tx, body);
    const created = await tx.mrpForecast.create({
      data: { itemId: data.itemId, forecastDate: dayDate(data.forecastDate), qty: data.qty, notes: data.notes, createdById: user.id },
    });
    await audit(user.email, "CREATE", "MrpForecast", created.id, tx, {
      userId: user.id,
      details: { itemId: data.itemId, forecastDate: data.forecastDate, qty: data.qty },
    });
    return created;
  });
  return ok({ id: row.id }, 201);
}

export async function updateForecast(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write")) return bad(`Your role (${user.role}) cannot edit forecasts`, 403);
  await prisma.$transaction(async (tx) => {
    const existing = await tx.mrpForecast.findUnique({ where: { id }, select: { id: true, itemId: true, forecastDate: true, qty: true } });
    if (!existing) throw new HttpError("Forecast not found", 404);
    const data = await validForecast(tx, body);
    await tx.mrpForecast.update({
      where: { id },
      data: { itemId: data.itemId, forecastDate: dayDate(data.forecastDate), qty: data.qty, notes: data.notes },
    });
    await audit(user.email, "UPDATE", "MrpForecast", id, tx, {
      userId: user.id,
      details: {
        from: { itemId: existing.itemId, forecastDate: isoDayOf(existing.forecastDate), qty: n(existing.qty) },
        to: { itemId: data.itemId, forecastDate: data.forecastDate, qty: data.qty },
      },
    });
  });
  return ok({ id });
}

export async function deleteForecast(id: number, user: SessionUser): Promise<Response> {
  if (!can(user.role, "mrp", "write")) return bad(`Your role (${user.role}) cannot edit forecasts`, 403);
  await prisma.$transaction(async (tx) => {
    const existing = await tx.mrpForecast.findUnique({ where: { id }, select: { id: true, itemId: true, forecastDate: true, qty: true } });
    if (!existing) throw new HttpError("Forecast not found", 404);
    await tx.mrpForecast.delete({ where: { id } });
    await audit(user.email, "DELETE", "MrpForecast", id, tx, {
      userId: user.id,
      details: { itemId: existing.itemId, forecastDate: isoDayOf(existing.forecastDate), qty: n(existing.qty) },
    });
  });
  return ok({ ok: true });
}

/* ───────── form options (new-run page) ───────── */

export async function mrpFormOptions() {
  const [items, warehouses] = await Promise.all([
    prisma.item.findMany({
      where: { isActive: true, type: { not: "SERVICE" } },
      select: { id: true, code: true, name: true, type: true, uom: { select: { code: true } } },
      orderBy: { code: "asc" },
    }),
    prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true, kind: true }, orderBy: { code: "asc" } }),
  ]);
  return {
    items: items.map((i) => ({ id: i.id, code: i.code, name: i.name, type: i.type, uom: i.uom?.code ?? null })),
    // Only stores whose stock is available can be counted (shop-floor, QC-hold and rejection stores are not).
    warehouses: warehouses.filter((w) => isNettable(effectiveKind(w))).map((w) => ({ id: w.id, code: w.code, name: w.name })),
  };
}

export type MrpProjectOption = { id: number; code: string; name: string; status: string; salesOrder: string | null };

/** Projects a project-scoped run can plan (not cancelled, completed or closed). */
export async function mrpProjectOptions(): Promise<MrpProjectOption[]> {
  const rows = await prisma.project.findMany({
    where: { status: { notIn: ["CANCELLED", "COMPLETED"] }, closedAt: null },
    select: { id: true, code: true, name: true, status: true, salesOrder: { select: { number: true } } },
    orderBy: { id: "desc" },
    take: 500,
  });
  return rows.map((p) => ({ id: p.id, code: p.code, name: p.name, status: p.status, salesOrder: p.salesOrder?.number ?? null }));
}

/** Parameters of an earlier run, to pre-fill a re-run. */
export async function mrpRunDefaults(fromId: number | null): Promise<Partial<MrpRunParams> & { fromNumber?: string }> {
  if (!fromId) return {};
  const run = await prisma.mrpRun.findUnique({
    where: { id: fromId },
    include: {
      demands: {
        // Only items that can still be planned (the form offers active, non-service items only).
        where: { source: "MANUAL", item: { isActive: true, type: { not: "SERVICE" } } },
        orderBy: { id: "asc" },
        select: { itemId: true, qty: true, requiredDate: true, sourceRef: true },
      },
    },
  });
  if (!run) return {};
  const today = todayISO();
  return {
    fromNumber: run.number,
    horizonDays: run.horizonDays,
    includeSalesOrders: run.includeSalesOrders,
    includeMinStock: run.includeMinStock,
    includeForecast: run.includeForecast,
    includeOpenPOs: run.includeOpenPOs,
    includeRequisitions: run.includeRequisitions,
    includeWip: run.includeWip,
    warehouseIds: parseWarehouseIds(run.warehouseIds),
    projectId: run.projectId,
    manualLines: run.demands
      .map((d) => {
        const date = isoDayOf(d.requiredDate);
        const notes = d.sourceRef?.replace(/^Manual line \d+( — )?/, "") || null;
        return { itemId: d.itemId, qty: n(d.qty), date: date < today ? today : date, notes };
      }),
  };
}
