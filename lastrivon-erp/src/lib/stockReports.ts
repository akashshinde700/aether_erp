/**
 * Stock reports (round 3, module A5 stockReports). Read-only: nothing here writes to the database.
 *
 * - `stockStatement`: period stock statement per item (and warehouse). Every ledger row of the period
 *   is put in the column of its refType's category (lib/stockRefTypes `refCategory`) as a signed net
 *   (qty in − qty out), so closing = opening + openingEntries + receipts + issues + production + outward
 *   + returns + transfersNet + adjustments + other — exactly the ledger balance at the end of `to`.
 *   Reserved and available (ATP, lib/reservations) are today's figures.
 * - `stockBuckets`: per item, on hand split into available (nettable stores − held lots − reserved),
 *   reserved, WIP (shop floor), blocked (QC hold + rejection store + held lots + qty received on
 *   PENDING GRNs) and stock in inactive warehouses:
 *   onHand = available + reserved + held + wip + qcHold + rejected + inactive.
 * - `bomVariance`: BOM standard quantity for the good output against actual consumption
 *   (PRODUCTION_CONSUME + PRODUCTION_REWORK_CONSUME + BAY_CONSUME). ISSUE_SLIP_OUT / ISSUE_SLIP_IN (and
 *   the slip returns) only move stock to and from the shop floor, so they are never counted: bay
 *   material is counted once, when it is consumed. Wastage % is compared with the BOM line scrap %.
 *   A batch's output day is completedAt (its batch date when that is missing: legacy and seeded
 *   batches). Consumption by a job with no good output in the period is listed as NO_OUTPUT and kept
 *   out of the variance, the totals and the roll-ups (totals.noOutputValue).
 * - `inventoryPlanning`: SLOW (no receipt, issue, production or dispatch for more than 90 days) and
 *   DEAD (more than 180 days) stock, and reorder suggestions: suggested = max(reorderQty,
 *   minStock − ATP) when ATP is at or below the minimum level.
 * - `monthEndRates`: weighted-average accepted GRN rate of an item as it stood at each month end (the
 *   inventory dashboard values its in/out trend at the historical rate, not today's).
 *
 * Dates are IST business days ("YYYY-MM-DD"). Bounds are the IST day's first instant, so both
 * date-only values (UTC midnight of the IST day) and real timestamps fall on the right day.
 * Quantities are rounded to 3 decimals and money to 2.
 */
import type { ItemType, Prisma } from "@prisma/client";
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { todayISO } from "./format";
import { refCategory, type StockRefCategory } from "./stockRefTypes";
import { effectiveKind, WAREHOUSE_KINDS, type WarehouseKindKey } from "./warehouseKindMeta";
import { atpSummary, type ItemAtp } from "./reservations";
import { itemUnitValues } from "./valuation";
import { explodeBom } from "./bom";
import { normalizeProjectNo } from "./pm";

/* ───────────────────────── numbers and dates ───────────────────────── */

const EPS = 0.0005;
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const clean = (n: number) => (Math.abs(n) < EPS ? 0 : r3(n));

/** A real calendar day written as YYYY-MM-DD. */
export function isIsoDay(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = ISO_DAY.exec(s);
  if (!m) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** First instant of an IST calendar day. */
export function istDayStart(day: string): Date {
  if (!isIsoDay(day)) throw new HttpError(`"${day}" is not a date (use YYYY-MM-DD)`, 422);
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - IST_OFFSET_MS);
}

/** First instant after an IST calendar day. */
export function istDayEnd(day: string): Date {
  return new Date(istDayStart(day).getTime() + DAY_MS);
}

/** IST calendar day of any instant or date-only value. */
export function istDay(d: Date | string): string {
  return todayISO(new Date(d));
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole IST days from `day` to `today` (positive = `day` is in the past). */
export function daysBetween(day: string, today: string): number {
  return Math.round((Date.parse(`${today}T00:00:00.000Z`) - Date.parse(`${day}T00:00:00.000Z`)) / DAY_MS);
}

/** First day of the IST month of `day`. */
export function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

type Range = { from: string | null; to: string | null };

function rangeWhere(range: Range): Prisma.DateTimeFilter | undefined {
  if (!range.from && !range.to) return undefined;
  return {
    ...(range.from ? { gte: istDayStart(range.from) } : {}),
    ...(range.to ? { lt: istDayEnd(range.to) } : {}),
  };
}

function checkRange(range: Range, maxDays = 3700): void {
  if (range.from && !isIsoDay(range.from)) throw new HttpError(`From date "${range.from}" is not a date (use YYYY-MM-DD)`, 422);
  if (range.to && !isIsoDay(range.to)) throw new HttpError(`To date "${range.to}" is not a date (use YYYY-MM-DD)`, 422);
  if (range.from && range.to) {
    if (range.from > range.to) throw new HttpError("The From date must be on or before the To date", 422);
    if (daysBetween(range.from, range.to) > maxDays) throw new HttpError(`The period may span at most ${maxDays} days`, 422);
  }
}

const chunk = <T,>(xs: readonly T[], size = 500): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
};

const ids = (xs: readonly (number | null | undefined)[]) =>
  [...new Set(xs.filter((x): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0))];

/** Current unit values (lib/valuation chain: GRN average → purchase rate → standard cost → BOM roll-up). */
async function ratesOf(itemIds: readonly number[], db: DbClient): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!itemIds.length) return out;
  for (const [id, v] of await itemUnitValues(itemIds, db)) out.set(id, num(v.rate));
  return out;
}

type ItemMeta = {
  id: number; code: string; name: string; type: ItemType; isActive: boolean; uom: string | null;
  categoryId: number | null; category: string | null;
};

const ITEM_META_SELECT = {
  id: true, code: true, name: true, type: true, isActive: true, categoryId: true,
  uom: { select: { code: true } }, category: { select: { name: true } },
} as const;

async function itemMetas(itemIds: readonly number[], db: DbClient): Promise<Map<number, ItemMeta>> {
  const out = new Map<number, ItemMeta>();
  for (const part of chunk(ids(itemIds))) {
    const rows = await db.item.findMany({ where: { id: { in: part } }, select: ITEM_META_SELECT });
    for (const i of rows) {
      out.set(i.id, {
        id: i.id, code: i.code, name: i.name, type: i.type, isActive: i.isActive, categoryId: i.categoryId,
        uom: i.uom?.code ?? null, category: i.category?.name ?? null,
      });
    }
  }
  return out;
}

/** Item filter shared by the reports: an item id, a code/name search, an item type, a category. */
export type ItemFilter = { itemId?: number | null; q?: string | null; type?: ItemType | null; categoryId?: number | null };

/** The item ids a filter allows (null = every item). */
async function allowedItems(f: ItemFilter, db: DbClient): Promise<Set<number> | null> {
  const where: Prisma.ItemWhereInput = {};
  let any = false;
  if (f.itemId) { where.id = f.itemId; any = true; }
  const q = (f.q ?? "").trim();
  if (q) { where.OR = [{ code: { contains: q } }, { name: { contains: q } }]; any = true; }
  if (f.type) { where.type = f.type; any = true; }
  if (f.categoryId) { where.categoryId = f.categoryId; any = true; }
  if (!any) return null;
  const rows = await db.item.findMany({ where, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

type WarehouseRow = { id: number; code: string; name: string; kind: WarehouseKindKey; isActive: boolean };

async function warehouseMap(db: DbClient): Promise<Map<number, WarehouseRow>> {
  const rows = await db.warehouse.findMany({ select: { id: true, code: true, name: true, kind: true, isActive: true } });
  return new Map(rows.map((w) => [w.id, { id: w.id, code: w.code, name: w.name, kind: effectiveKind(w), isActive: w.isActive }]));
}

/* ───────────────────────── stock statement ───────────────────────── */

/** Statement columns (signed nets) in display order, and the category each one collects. */
export const STATEMENT_MOVEMENT_FIELDS = [
  "openingEntries", "receipts", "issues", "production", "outward", "returns", "transfersNet", "adjustments", "other",
] as const;
export type StatementMovementField = (typeof STATEMENT_MOVEMENT_FIELDS)[number];

export const STATEMENT_FIELD_OF: Readonly<Record<StockRefCategory, StatementMovementField>> = {
  OPENING: "openingEntries",
  RECEIPT: "receipts",
  ISSUE: "issues",
  PRODUCTION: "production",
  OUTWARD: "outward",
  RETURN: "returns",
  TRANSFER: "transfersNet",
  ADJUSTMENT: "adjustments",
  OTHER: "other",
};

export const STATEMENT_FIELD_LABELS: Readonly<Record<StatementMovementField, string>> = {
  openingEntries: "Opening entries",
  receipts: "Receipts",
  issues: "Issues",
  production: "Production",
  outward: "Outward",
  returns: "Returns",
  transfersNet: "Transfers (net)",
  adjustments: "Adjustments",
  other: "Other",
};

export type StatementGroup = "warehouse" | "item";

export type StatementParams = ItemFilter & {
  from: string;
  to: string;
  warehouseId?: number | null;
  group?: StatementGroup;
};

export type StatementRow = {
  key: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  itemType: string;
  uom: string | null;
  /** null when the row sums every warehouse (group "item" without a warehouse filter). */
  warehouseId: number | null;
  warehouseCode: string | null;
  warehouseName: string | null;
  warehouseKind: WarehouseKindKey | null;
  /** Balance brought forward: every movement dated before `from`. */
  opening: number;
  openingEntries: number;
  receipts: number;
  issues: number;
  production: number;
  outward: number;
  returns: number;
  transfersNet: number;
  adjustments: number;
  other: number;
  /** Gross quantities of the period. */
  totalIn: number;
  totalOut: number;
  /** opening + the movement columns = the ledger balance at the end of `to`. */
  closing: number;
  /** Today's reserved and available-to-promise figures (not as of `to`). */
  reserved: number;
  atp: number;
  /** Current unit value and the closing quantity valued at it. */
  rate: number;
  closingValue: number;
};

export type StockStatement = {
  from: string;
  to: string;
  group: StatementGroup;
  warehouse: { id: number; code: string; name: string; kind: WarehouseKindKey } | null;
  rows: StatementRow[];
  truncated: boolean;
  /** Fields with a non-zero figure somewhere (pages hide empty optional columns). */
  usedFields: StatementMovementField[];
  totals: { rows: number; items: number; closingValue: number; movements: number };
};

export const STATEMENT_MAX_ROWS = 5000;

export async function stockStatement(params: StatementParams, db: DbClient = prisma): Promise<StockStatement> {
  const range = { from: params.from, to: params.to };
  if (!params.from || !params.to) throw new HttpError("Choose the From and To dates", 422);
  checkRange(range);
  const group: StatementGroup = params.group === "item" ? "item" : "warehouse";
  const fromStart = istDayStart(params.from);
  const toEnd = istDayEnd(params.to);

  const whs = await warehouseMap(db);
  let warehouse: StockStatement["warehouse"] = null;
  if (params.warehouseId) {
    const w = whs.get(params.warehouseId);
    if (!w) throw new HttpError("Warehouse not found", 404);
    warehouse = { id: w.id, code: w.code, name: w.name, kind: w.kind };
  }
  if (params.itemId) {
    const it = await db.item.findUnique({ where: { id: params.itemId }, select: { id: true } });
    if (!it) throw new HttpError("Item not found", 404);
  }
  const allowed = await allowedItems(params, db);

  const base: Prisma.StockLedgerWhereInput = {
    ...(params.itemId ? { itemId: params.itemId } : {}),
    ...(params.warehouseId ? { warehouseId: params.warehouseId } : {}),
  };
  const opening = await db.stockLedger.groupBy({
    by: ["itemId", "warehouseId"],
    where: { ...base, date: { lt: fromStart } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const period = await db.stockLedger.groupBy({
    by: ["itemId", "warehouseId", "refType"],
    where: { ...base, date: { gte: fromStart, lt: toEnd } },
    _sum: { qtyIn: true, qtyOut: true },
    _count: { _all: true },
  });

  type Acc = Omit<StatementRow, "itemCode" | "itemName" | "itemType" | "uom" | "warehouseCode" | "warehouseName" | "warehouseKind" | "reserved" | "atp" | "rate" | "closingValue" | "closing"> & { moves: number };
  const acc = new Map<string, Acc>();
  const keyOf = (itemId: number, warehouseId: number) => (group === "item" && !params.warehouseId ? `${itemId}` : `${itemId}:${warehouseId}`);
  const rowOf = (itemId: number, warehouseId: number): Acc | null => {
    if (allowed && !allowed.has(itemId)) return null;
    const key = keyOf(itemId, warehouseId);
    let r = acc.get(key);
    if (!r) {
      r = {
        key, itemId, warehouseId: group === "item" && !params.warehouseId ? null : warehouseId,
        opening: 0, openingEntries: 0, receipts: 0, issues: 0, production: 0, outward: 0, returns: 0,
        transfersNet: 0, adjustments: 0, other: 0, totalIn: 0, totalOut: 0, moves: 0,
      };
      acc.set(key, r);
    }
    return r;
  };
  for (const g of opening) {
    const r = rowOf(g.itemId, g.warehouseId);
    if (r) r.opening += num(g._sum.qtyIn) - num(g._sum.qtyOut);
  }
  for (const g of period) {
    const r = rowOf(g.itemId, g.warehouseId);
    if (!r) continue;
    const qIn = num(g._sum.qtyIn);
    const qOut = num(g._sum.qtyOut);
    r[STATEMENT_FIELD_OF[refCategory(g.refType)]] += qIn - qOut;
    r.totalIn += qIn;
    r.totalOut += qOut;
    r.moves += g._count._all;
  }

  const live = [...acc.values()].filter((r) => r.moves > 0 || Math.abs(r.opening) >= EPS);
  const itemIds = ids(live.map((r) => r.itemId));
  const metas = await itemMetas(itemIds, db);
  const atp = await atpSummary(itemIds, db);
  const rates = await ratesOf(itemIds, db);
  const used = new Set<StatementMovementField>();

  const rows: StatementRow[] = live.map((r) => {
    const m = metas.get(r.itemId);
    const w = r.warehouseId ? whs.get(r.warehouseId) : undefined;
    const fields = Object.fromEntries(STATEMENT_MOVEMENT_FIELDS.map((f) => [f, clean(r[f])])) as Record<StatementMovementField, number>;
    for (const f of STATEMENT_MOVEMENT_FIELDS) if (fields[f] !== 0) used.add(f);
    const openingQty = clean(r.opening);
    const closing = clean(openingQty + STATEMENT_MOVEMENT_FIELDS.reduce((s, f) => s + fields[f], 0));
    const a: ItemAtp | undefined = atp.get(r.itemId);
    let reserved = 0;
    let available = 0;
    if (a) {
      if (r.warehouseId === null) {
        reserved = a.reserved;
        available = a.atp;
      } else {
        const wa = a.warehouses.find((x) => x.warehouseId === r.warehouseId);
        reserved = wa?.reserved ?? 0;
        available = wa ? (wa.nettable ? wa.atp : 0) : 0;
      }
    }
    const rate = rates.get(r.itemId) ?? 0;
    return {
      key: r.key,
      itemId: r.itemId,
      itemCode: m?.code ?? `#${r.itemId}`,
      itemName: m?.name ?? "",
      itemType: m?.type ?? "",
      uom: m?.uom ?? null,
      warehouseId: r.warehouseId,
      warehouseCode: w?.code ?? null,
      warehouseName: w?.name ?? null,
      warehouseKind: w?.kind ?? null,
      opening: openingQty,
      ...fields,
      totalIn: clean(r.totalIn),
      totalOut: clean(r.totalOut),
      closing,
      reserved: clean(reserved),
      atp: clean(available),
      rate,
      closingValue: r2(Math.max(0, closing) * rate),
    };
  });
  rows.sort((a, b) => a.itemCode.localeCompare(b.itemCode) || (a.warehouseCode ?? "").localeCompare(b.warehouseCode ?? ""));
  const truncated = rows.length > STATEMENT_MAX_ROWS;
  const shown = truncated ? rows.slice(0, STATEMENT_MAX_ROWS) : rows;
  return {
    from: params.from,
    to: params.to,
    group,
    warehouse,
    rows: shown,
    truncated,
    usedFields: STATEMENT_MOVEMENT_FIELDS.filter((f) => used.has(f)),
    totals: {
      rows: rows.length,
      items: new Set(rows.map((r) => r.itemId)).size,
      closingValue: r2(rows.reduce((s, r) => s + r.closingValue, 0)),
      movements: live.reduce((s, r) => s + r.moves, 0),
    },
  };
}

/* ───────────────────────── stock buckets ───────────────────────── */

export type BucketParams = ItemFilter & { warehouseId?: number | null; take?: number };

export type BucketRow = {
  itemId: number;
  code: string;
  name: string;
  type: string;
  uom: string | null;
  isActive: boolean;
  /** Every warehouse (or the chosen one), whatever its kind. */
  onHand: number;
  /** In active nettable stores. */
  nettable: number;
  /** Part of `nettable` in quarantined / on-hold / rejected / expired lots. */
  held: number;
  /** ACTIVE reservations (effective share for one warehouse). */
  reserved: number;
  /** nettable − held − reserved (negative when over-reserved). */
  available: number;
  wip: number;
  qcHold: number;
  rejected: number;
  /** Stock left in inactive warehouses. */
  inactive: number;
  /** Received on GRNs that are still PENDING (not in stock yet). */
  pendingGrn: number;
  /** qcHold + rejected + held + pendingGrn. */
  blocked: number;
  /** qcHold + rejected + held (the part of on-hand that is blocked). */
  blockedOnHand: number;
  /** Physical stock per effective warehouse kind (active warehouses). */
  byKind: Record<WarehouseKindKey, number>;
  rate: number;
  onHandValue: number;
  availableValue: number;
  reservedValue: number;
  wipValue: number;
  blockedValue: number;
};

export type BucketTotals = {
  items: number;
  onHandValue: number;
  availableValue: number;
  reservedValue: number;
  wipValue: number;
  blockedValue: number;
  /** Value of stock per effective warehouse kind. */
  byKindValue: Record<WarehouseKindKey, number>;
};

export type StockBuckets = {
  rows: BucketRow[];
  truncated: boolean;
  warehouse: { id: number; code: string; name: string; kind: WarehouseKindKey; isActive: boolean } | null;
  totals: BucketTotals;
};

const zeroKinds = (): Record<WarehouseKindKey, number> =>
  Object.fromEntries(WAREHOUSE_KINDS.map((k) => [k, 0])) as Record<WarehouseKindKey, number>;

export async function stockBuckets(params: BucketParams = {}, db: DbClient = prisma): Promise<StockBuckets> {
  const whs = await warehouseMap(db);
  let warehouse: StockBuckets["warehouse"] = null;
  if (params.warehouseId) {
    const w = whs.get(params.warehouseId);
    if (!w) throw new HttpError("Warehouse not found", 404);
    warehouse = { id: w.id, code: w.code, name: w.name, kind: w.kind, isActive: w.isActive };
  }
  const allowed = await allowedItems(params, db);
  const all = await atpSummary(params.itemId ? [params.itemId] : "all", db);
  const pendingRows = await db.grnLine.groupBy({
    by: ["itemId", "warehouseId"],
    where: { grn: { is: { status: "PENDING" } }, ...(params.itemId ? { itemId: params.itemId } : {}) },
    _sum: { qty: true },
  });
  const pending = new Map<number, number>();
  for (const p of pendingRows) {
    if (warehouse && p.warehouseId !== warehouse.id) continue;
    pending.set(p.itemId, (pending.get(p.itemId) ?? 0) + num(p._sum.qty));
  }

  const candidate = ids([...all.keys(), ...pending.keys(), ...(params.itemId ? [params.itemId] : [])])
    .filter((id) => !allowed || allowed.has(id));
  const metas = await itemMetas(candidate, db);
  const itemIds = candidate.filter((id) => {
    const m = metas.get(id);
    return m && m.type !== "SERVICE";
  });
  const rates = await ratesOf(itemIds, db);

  const rows: BucketRow[] = [];
  for (const id of itemIds) {
    const m = metas.get(id)!;
    const a = all.get(id);
    const byKind = zeroKinds();
    let onHand = 0;
    let nettable = 0;
    let held = 0;
    let reserved = 0;
    let available = 0;
    let wip = 0;
    let qcHold = 0;
    let rejected = 0;
    let inactive = 0;
    for (const w of a?.warehouses ?? []) {
      if (warehouse && w.warehouseId !== warehouse.id) continue;
      onHand += w.physical;
      if (!w.active) { inactive += w.physical; continue; }
      byKind[w.kind] += w.physical;
      if (w.kind === "WIP") wip += w.physical;
      else if (w.kind === "QC_HOLD") qcHold += w.physical;
      else if (w.kind === "REJECTED") rejected += w.physical;
      if (warehouse && w.nettable) {
        nettable += w.physical;
        held += w.held;
        reserved += w.reserved;
        available += w.atp;
      }
    }
    if (!warehouse && a) {
      nettable = a.physical;
      held = a.held;
      reserved = a.reserved;
      available = a.atp;
    }
    const pendingGrn = clean(pending.get(id) ?? 0);
    const has = Math.abs(onHand) >= EPS || Math.abs(reserved) >= EPS || pendingGrn >= EPS;
    if (!has && id !== params.itemId) continue;
    const rate = rates.get(id) ?? 0;
    const blockedOnHand = clean(qcHold + rejected + held);
    const covered = Math.max(0, nettable - held);
    rows.push({
      itemId: id,
      code: m.code,
      name: m.name,
      type: m.type,
      uom: m.uom,
      isActive: m.isActive,
      onHand: clean(onHand),
      nettable: clean(nettable),
      held: clean(held),
      reserved: clean(reserved),
      available: clean(available),
      wip: clean(wip),
      qcHold: clean(qcHold),
      rejected: clean(rejected),
      inactive: clean(inactive),
      pendingGrn,
      blocked: clean(blockedOnHand + pendingGrn),
      blockedOnHand,
      byKind: Object.fromEntries(WAREHOUSE_KINDS.map((k) => [k, clean(byKind[k])])) as Record<WarehouseKindKey, number>,
      rate,
      onHandValue: r2(Math.max(0, onHand) * rate),
      availableValue: r2(Math.max(0, available) * rate),
      reservedValue: r2(Math.min(Math.max(0, reserved), covered) * rate),
      wipValue: r2(Math.max(0, wip) * rate),
      blockedValue: r2(Math.max(0, blockedOnHand) * rate),
    });
  }
  rows.sort((a, b) => a.code.localeCompare(b.code));
  const take = params.take && params.take > 0 ? params.take : rows.length;
  const byKindValue = zeroKinds();
  for (const r of rows) for (const k of WAREHOUSE_KINDS) byKindValue[k] += Math.max(0, r.byKind[k]) * r.rate;
  return {
    rows: rows.slice(0, take),
    truncated: rows.length > take,
    warehouse,
    totals: {
      items: rows.length,
      onHandValue: r2(rows.reduce((s, r) => s + r.onHandValue, 0)),
      availableValue: r2(rows.reduce((s, r) => s + r.availableValue, 0)),
      reservedValue: r2(rows.reduce((s, r) => s + r.reservedValue, 0)),
      wipValue: r2(rows.reduce((s, r) => s + r.wipValue, 0)),
      blockedValue: r2(rows.reduce((s, r) => s + r.blockedValue, 0)),
      byKindValue: Object.fromEntries(WAREHOUSE_KINDS.map((k) => [k, r2(byKindValue[k])])) as Record<WarehouseKindKey, number>,
    },
  };
}

/* ───────────────────────── BOM variance ───────────────────────── */

/** Ledger refTypes that are actual material consumption (ISSUE_SLIP_* are moves, never counted). */
export const CONSUMPTION_REF_TYPES = ["PRODUCTION_CONSUME", "PRODUCTION_REWORK_CONSUME", "BAY_CONSUME"] as const;
const PRODUCTION_CONSUME_TYPES = new Set<string>(["PRODUCTION_CONSUME", "PRODUCTION_REWORK_CONSUME"]);

/** Explosion reference quantity: per-unit figures keep 6 decimals after the explosion's 3-decimal rounding. */
const BOM_REF_QTY = 1000;

export type VarianceParams = {
  from?: string | null;
  to?: string | null;
  jobcardId?: number | null;
  projectId?: number | null;
  /** Finished item produced. */
  itemId?: number | null;
  /** One component only. */
  componentId?: number | null;
};

export type VarianceJobType = "JOBCARD" | "BATCH" | "SLIP";

/**
 * NO_OUTPUT: material consumed by a job with no good output in the period (work in progress, or output
 * recorded in another period). There is nothing to compare it with, so it is listed but kept out of the
 * variance, the over-allowance count, the totals and the roll-ups (totals.noOutputValue shows it).
 */
export type VarianceLineStatus = "OVER" | "WITHIN" | "UNDER" | "NOT_IN_BOM" | "NOT_CONSUMED" | "NO_OUTPUT";

export const VARIANCE_STATUS_LABELS: Readonly<Record<VarianceLineStatus, string>> = {
  OVER: "Over allowance",
  WITHIN: "Within allowance",
  UNDER: "Below standard",
  NOT_IN_BOM: "Not in BOM",
  NOT_CONSUMED: "Not consumed",
  NO_OUTPUT: "No output in period",
};

export type VarianceLine = {
  key: string;
  jobKey: string;
  jobType: VarianceJobType;
  jobId: number;
  jobNo: string;
  jobHref: string;
  componentId: number;
  componentCode: string;
  componentName: string;
  uom: string | null;
  /** BOM quantity for the good output, before the scrap allowance. */
  standardQty: number;
  /** BOM line scrap % (the wastage allowance). */
  scrapPct: number;
  /** standardQty × (1 + scrap% / 100). */
  allowedQty: number;
  /** PRODUCTION_CONSUME + PRODUCTION_REWORK_CONSUME. */
  productionQty: number;
  /** BAY_CONSUME (issue-slip material consumed on the shop floor). */
  bayQty: number;
  actualQty: number;
  /** actual − allowed (positive = consumed beyond the allowance); 0 for NO_OUTPUT lines. */
  varianceQty: number;
  /** (actual − standard) / standard × 100; null without a standard. */
  wastagePct: number | null;
  status: VarianceLineStatus;
  rate: number;
  standardValue: number;
  allowedValue: number;
  actualValue: number;
  /** (actual − allowed) × rate. */
  varianceValue: number;
};

export type VarianceJob = {
  jobKey: string;
  jobType: VarianceJobType;
  jobId: number;
  jobNo: string;
  jobHref: string;
  status: string;
  projectId: number | null;
  projectCode: string | null;
  finishedItemId: number | null;
  finishedCode: string | null;
  finishedName: string | null;
  /** Good output of the completed batches counted (rework output included). */
  output: number;
  rejected: number;
  scrap: number;
  batches: number;
  bomCodes: string[];
  standardValue: number;
  allowedValue: number;
  actualValue: number;
  varianceValue: number;
  /** (actual − standard) / standard value × 100. */
  wastagePct: number | null;
  overLines: number;
  /** Consumption without any good output in the period (work in progress or unrecorded output). */
  noOutput: boolean;
  /** Value of that consumption (its lines are NO_OUTPUT; not part of the variance). */
  noOutputValue: number;
  /** Why some standard could not be worked out (BOM explosion errors). */
  warnings: string[];
};

export type VarianceGroup = {
  key: string;
  label: string;
  href: string | null;
  jobs: number;
  output: number | null;
  standardValue: number;
  actualValue: number;
  varianceValue: number;
  wastagePct: number | null;
};

export type BomVarianceReport = {
  from: string | null;
  to: string | null;
  lines: VarianceLine[];
  jobs: VarianceJob[];
  byFinishedItem: VarianceGroup[];
  byProject: VarianceGroup[];
  /**
   * standard / allowed / actual / variance / wastage cover the jobs with good output (like for like);
   * noOutputJobs / noOutputValue are the consumption with no output in the period, kept apart.
   */
  totals: {
    jobs: number; lines: number; overLines: number; standardValue: number; allowedValue: number; actualValue: number; varianceValue: number;
    wastagePct: number | null; noOutputJobs: number; noOutputValue: number;
  };
};

type PerUnit = Map<number, { net: number; allowed: number }>;

/** Per-unit leaf requirement of a BOM (net and with scrap), or the explosion error. */
async function bomPerUnit(bomId: number, cache: Map<number, PerUnit | string>, db: DbClient): Promise<PerUnit | string> {
  const hit = cache.get(bomId);
  if (hit !== undefined) return hit;
  let out: PerUnit | string;
  try {
    const { leaves } = await explodeBom(bomId, BOM_REF_QTY, db);
    const m: PerUnit = new Map();
    for (const l of leaves) {
      const cur = m.get(l.itemId) ?? { net: 0, allowed: 0 };
      cur.net += num(l.qtyNet ?? l.qtyPlanned) / BOM_REF_QTY;
      cur.allowed += num(l.qtyPlanned) / BOM_REF_QTY;
      m.set(l.itemId, cur);
    }
    out = m;
  } catch (e) {
    out = e instanceof HttpError ? e.message : "The BOM could not be exploded";
  }
  cache.set(bomId, out);
  return out;
}

function lineStatus(standard: number, allowed: number, actual: number): VarianceLineStatus {
  if (standard < EPS) return actual >= EPS ? "NOT_IN_BOM" : "WITHIN";
  if (actual < EPS) return "NOT_CONSUMED";
  if (actual > allowed + EPS) return "OVER";
  if (actual < standard - EPS) return "UNDER";
  return "WITHIN";
}

export async function bomVariance(params: VarianceParams = {}, db: DbClient = prisma): Promise<BomVarianceReport> {
  const range: Range = { from: params.from || null, to: params.to || null };
  checkRange(range);
  const dateFilter = rangeWhere(range);
  const startMs = range.from ? istDayStart(range.from).getTime() : null;
  const endMs = range.to ? istDayEnd(range.to).getTime() : null;

  let project: { id: number; code: string } | null = null;
  if (params.projectId) {
    project = await db.project.findUnique({ where: { id: params.projectId }, select: { id: true, code: true } });
    if (!project) throw new HttpError("Project not found", 404);
  }
  if (params.jobcardId) {
    const jc = await db.jobcard.findUnique({ where: { id: params.jobcardId }, select: { id: true } });
    if (!jc) throw new HttpError("Work order not found", 404);
  }

  // 1. Consumption rows of the period.
  const consumption = await db.stockLedger.findMany({
    where: {
      refType: { in: [...CONSUMPTION_REF_TYPES] },
      ...(dateFilter ? { date: dateFilter } : {}),
      ...(params.componentId ? { itemId: params.componentId } : {}),
    },
    select: { itemId: true, refType: true, refId: true, qtyIn: true, qtyOut: true },
  });

  // 2. Completed batches: those whose consumption is in the period, and those completed in it. The
  //    output day is completedAt; batches completed before round 2 recorded it (and the demo seed)
  //    have none, so their batch date stands in (their stock moved on that date).
  const batchIds = ids(consumption.filter((c) => PRODUCTION_CONSUME_TYPES.has(c.refType)).map((c) => c.refId));
  const batchSelect = {
    id: true, number: true, status: true, itemId: true, bomId: true, jobcardId: true, projectId: true, date: true,
    qtyPlanned: true, qtyProduced: true, qtyRejected: true, qtyScrap: true, completedAt: true, reworkOfBatchId: true,
    bom: { select: { id: true, code: true } },
    materials: { select: { itemId: true, qtyPlanned: true, bomItem: { select: { scrapPct: true } } } },
  } as const;
  type BatchRow = Prisma.ProductionBatchGetPayload<{ select: typeof batchSelect }>;
  const batches = new Map<number, BatchRow>();
  for (const part of chunk(batchIds)) {
    for (const b of await db.productionBatch.findMany({ where: { id: { in: part } }, select: batchSelect })) batches.set(b.id, b);
  }
  const completedInRange = await db.productionBatch.findMany({
    where: {
      status: "COMPLETED",
      ...(dateFilter ? { OR: [{ completedAt: dateFilter }, { completedAt: null, date: dateFilter }] } : {}),
    },
    select: batchSelect,
  });
  for (const b of completedInRange) batches.set(b.id, b);

  // 3. Issue slips behind the bay consumption.
  const slipIds = ids(consumption.filter((c) => c.refType === "BAY_CONSUME").map((c) => c.refId));
  const slips = new Map<number, { id: number; number: string; status: string; jobcardId: number | null; bomId: number | null; projectId: number | null; bom: { finishedItemId: number; code: string } | null }>();
  for (const part of chunk(slipIds)) {
    const rows = await db.issueSlip.findMany({
      where: { id: { in: part } },
      select: { id: true, number: true, status: true, jobcardId: true, bomId: true, projectId: true, bom: { select: { finishedItemId: true, code: true } } },
    });
    for (const s of rows) slips.set(s.id, s);
  }

  // 4. Work orders.
  const jcIds = ids([...[...batches.values()].map((b) => b.jobcardId), ...[...slips.values()].map((s) => s.jobcardId)]);
  const jobcards = new Map<number, { id: number; number: string; status: string; itemId: number | null; bomId: number | null; projectId: number | null; projectNumber: string | null }>();
  for (const part of chunk(jcIds)) {
    const rows = await db.jobcard.findMany({
      where: { id: { in: part } },
      select: { id: true, number: true, status: true, itemId: true, bomId: true, projectId: true, projectNumber: true },
    });
    for (const j of rows) jobcards.set(j.id, j);
  }

  type Job = {
    key: string; type: VarianceJobType; id: number; no: string; href: string; status: string;
    projectId: number | null; finishedItemId: number | null; batches: BatchRow[];
  };
  const jobs = new Map<string, Job>();
  const jobForJobcard = (jcId: number): Job | null => {
    const jc = jobcards.get(jcId);
    if (!jc) return null;
    const key = `JC:${jc.id}`;
    let j = jobs.get(key);
    if (!j) {
      j = { key, type: "JOBCARD", id: jc.id, no: jc.number, href: `/jobcards/${jc.id}`, status: jc.status, projectId: jc.projectId, finishedItemId: jc.itemId, batches: [] };
      jobs.set(key, j);
    }
    return j;
  };
  const jobOfBatch = (b: BatchRow): Job | null => {
    if (b.jobcardId) {
      const j = jobForJobcard(b.jobcardId);
      if (j && j.finishedItemId === null) j.finishedItemId = b.itemId;
      if (j && j.projectId === null && b.projectId) j.projectId = b.projectId;
      return j;
    }
    const key = `PB:${b.id}`;
    let j = jobs.get(key);
    if (!j) {
      j = { key, type: "BATCH", id: b.id, no: b.number, href: `/production/${b.id}`, status: b.status, projectId: b.projectId, finishedItemId: b.itemId, batches: [] };
      jobs.set(key, j);
    }
    return j;
  };
  const jobOfSlip = (s: { id: number; number: string; status: string; jobcardId: number | null; projectId: number | null; bom: { finishedItemId: number } | null }): Job | null => {
    if (s.jobcardId) {
      const j = jobForJobcard(s.jobcardId);
      if (j && j.projectId === null && s.projectId) j.projectId = s.projectId;
      return j;
    }
    const key = `IS:${s.id}`;
    let j = jobs.get(key);
    if (!j) {
      j = { key, type: "SLIP", id: s.id, no: s.number, href: `/issue-slips/${s.id}`, status: s.status, projectId: s.projectId, finishedItemId: s.bom?.finishedItemId ?? null, batches: [] };
      jobs.set(key, j);
    }
    return j;
  };

  // Output counts only completed batches; a cancelled batch's consumption was reversed with it.
  const outputInRange = (b: BatchRow) => {
    const at = b.completedAt ?? b.date;
    if (b.status !== "COMPLETED" || !at) return false;
    const t = at.getTime();
    return (startMs === null || t >= startMs) && (endMs === null || t < endMs);
  };
  for (const b of batches.values()) {
    if (b.status !== "COMPLETED") continue;
    const j = jobOfBatch(b);
    if (j && outputInRange(b)) j.batches.push(b);
  }

  type Agg = { productionQty: number; bayQty: number; standard: number; allowed: number };
  const lines = new Map<string, Agg>();
  const lineOf = (jobKey: string, itemId: number): Agg => {
    const key = `${jobKey}|${itemId}`;
    let a = lines.get(key);
    if (!a) {
      a = { productionQty: 0, bayQty: 0, standard: 0, allowed: 0 };
      lines.set(key, a);
    }
    return a;
  };
  for (const c of consumption) {
    let job: Job | null = null;
    const qty = num(c.qtyOut) - num(c.qtyIn);
    if (PRODUCTION_CONSUME_TYPES.has(c.refType)) {
      const b = c.refId ? batches.get(c.refId) : undefined;
      if (!b || b.status !== "COMPLETED") continue;
      job = jobOfBatch(b);
    } else {
      const s = c.refId ? slips.get(c.refId) : undefined;
      if (!s) continue;
      job = jobOfSlip(s);
    }
    if (!job) continue;
    const a = lineOf(job.key, c.itemId);
    if (c.refType === "BAY_CONSUME") a.bayQty += qty;
    else a.productionQty += qty;
  }

  // 5. Filters at job level.
  const projectMatch = (j: Job): boolean => {
    if (!project) return true;
    if (j.projectId === project.id) return true;
    if (j.type === "JOBCARD") {
      const jc = jobcards.get(j.id);
      if (jc && jc.projectId === null && normalizeProjectNo(jc.projectNumber) === normalizeProjectNo(project.code)) return true;
    }
    return j.batches.some((b) => b.projectId === project!.id);
  };
  const kept = [...jobs.values()].filter((j) =>
    (!params.jobcardId || (j.type === "JOBCARD" && j.id === params.jobcardId))
    && (!params.itemId || j.finishedItemId === params.itemId)
    && projectMatch(j));
  const keptKeys = new Set(kept.map((j) => j.key));

  // 6. Standards for the good output.
  const bomCache = new Map<number, PerUnit | string>();
  const activeBomCache = new Map<number, number | null>();
  const bomCodes = new Map<number, string>();
  const warnings = new Map<string, Set<string>>();
  const warn = (jobKey: string, text: string) => {
    const set = warnings.get(jobKey) ?? new Set<string>();
    set.add(text);
    warnings.set(jobKey, set);
  };
  const activeBomOf = async (itemId: number): Promise<number | null> => {
    if (activeBomCache.has(itemId)) return activeBomCache.get(itemId) ?? null;
    const b = await db.bom.findFirst({ where: { finishedItemId: itemId, isActive: true, projectId: null }, orderBy: { id: "asc" }, select: { id: true, code: true } });
    activeBomCache.set(itemId, b?.id ?? null);
    if (b) bomCodes.set(b.id, b.code);
    return b?.id ?? null;
  };
  for (const j of kept) {
    for (const b of j.batches) {
      const good = num(b.qtyProduced);
      if (good < EPS) continue;
      const jc = b.jobcardId ? jobcards.get(b.jobcardId) : undefined;
      const bomId = b.bomId ?? jc?.bomId ?? (await activeBomOf(b.itemId));
      if (b.bom) bomCodes.set(b.bom.id, b.bom.code);
      let per: PerUnit | string | null = bomId ? await bomPerUnit(bomId, bomCache, db) : null;
      if (typeof per === "string") {
        warn(j.key, `${b.number}: ${per} — the planned materials are used as the standard`);
        per = null;
      }
      if (per) {
        for (const [itemId, u] of per) {
          if (params.componentId && itemId !== params.componentId) continue;
          const a = lineOf(j.key, itemId);
          a.standard += u.net * good;
          a.allowed += u.allowed * good;
        }
        continue;
      }
      // No BOM: the batch's planned material lines, scaled to the good output, are the standard.
      const planned = num(b.qtyPlanned);
      if (!b.materials.length || planned < EPS) {
        warn(j.key, `${b.number}: no BOM and no planned materials — no standard`);
        continue;
      }
      if (!bomId) warn(j.key, `${b.number}: no BOM — the planned materials are used as the standard`);
      for (const mat of b.materials) {
        if (params.componentId && mat.itemId !== params.componentId) continue;
        const allowed = (num(mat.qtyPlanned) / planned) * good;
        const scrap = Math.min(Math.max(num(mat.bomItem?.scrapPct), 0), 100);
        const a = lineOf(j.key, mat.itemId);
        a.allowed += allowed;
        a.standard += allowed / (1 + scrap / 100);
      }
    }
  }

  // 7. Lines, values and roll-ups.
  const componentIds = ids([...lines.keys()].filter((k) => keptKeys.has(k.split("|")[0])).map((k) => Number(k.split("|")[1])));
  const finishedIds = ids(kept.map((j) => j.finishedItemId));
  const metas = await itemMetas([...componentIds, ...finishedIds], db);
  const rates = await ratesOf(componentIds, db);
  const projectIds = ids(kept.map((j) => j.projectId));
  const projects = new Map<number, string>();
  for (const part of chunk(projectIds)) {
    for (const p of await db.project.findMany({ where: { id: { in: part } }, select: { id: true, code: true } })) projects.set(p.id, p.code);
  }
  if (project) projects.set(project.id, project.code);

  // A job with no good output in the period has no standard: its consumption is NO_OUTPUT, not "not in BOM".
  const withOutput = new Set(kept.filter((j) => j.batches.some((b) => num(b.qtyProduced) >= EPS)).map((j) => j.key));
  const outLines: VarianceLine[] = [];
  type JobAgg = { std: number; allowed: number; actual: number; variance: number; over: number; consumed: number; noOutput: number };
  const emptyAgg = (): JobAgg => ({ std: 0, allowed: 0, actual: 0, variance: 0, over: 0, consumed: 0, noOutput: 0 });
  const jobAgg = new Map<string, JobAgg>();
  for (const [key, a] of lines) {
    const [jobKey, itemIdText] = key.split("|");
    if (!keptKeys.has(jobKey)) continue;
    const j = jobs.get(jobKey)!;
    const itemId = Number(itemIdText);
    const m = metas.get(itemId);
    const standardQty = clean(a.standard);
    const allowedQty = clean(a.allowed);
    const productionQty = clean(a.productionQty);
    const bayQty = clean(a.bayQty);
    const actualQty = clean(productionQty + bayQty);
    if (standardQty === 0 && allowedQty === 0 && actualQty === 0) continue;
    const rate = rates.get(itemId) ?? 0;
    const noOutput = !withOutput.has(jobKey);
    const status: VarianceLineStatus = noOutput ? "NO_OUTPUT" : lineStatus(standardQty, allowedQty, actualQty);
    const line: VarianceLine = {
      key,
      jobKey,
      jobType: j.type,
      jobId: j.id,
      jobNo: j.no,
      jobHref: j.href,
      componentId: itemId,
      componentCode: m?.code ?? `#${itemId}`,
      componentName: m?.name ?? "",
      uom: m?.uom ?? null,
      standardQty,
      scrapPct: standardQty > 0 ? r2((allowedQty / standardQty - 1) * 100) : 0,
      allowedQty,
      productionQty,
      bayQty,
      actualQty,
      varianceQty: noOutput ? 0 : clean(actualQty - allowedQty),
      wastagePct: standardQty > 0 ? r2(((actualQty - standardQty) / standardQty) * 100) : null,
      status,
      rate,
      standardValue: r2(standardQty * rate),
      allowedValue: r2(allowedQty * rate),
      actualValue: r2(actualQty * rate),
      varianceValue: noOutput ? 0 : r2((actualQty - allowedQty) * rate),
    };
    outLines.push(line);
    const g = jobAgg.get(jobKey) ?? emptyAgg();
    g.std += line.standardValue;
    g.allowed += line.allowedValue;
    g.actual += line.actualValue;
    g.variance += line.varianceValue;
    g.consumed += actualQty;
    if (noOutput) g.noOutput += line.actualValue;
    if (status === "OVER" || status === "NOT_IN_BOM") g.over += 1;
    jobAgg.set(jobKey, g);
  }
  outLines.sort((x, y) => x.jobNo.localeCompare(y.jobNo) || x.componentCode.localeCompare(y.componentCode));
  const jobsWithLines = new Set(outLines.map((l) => l.jobKey));

  const outJobs: VarianceJob[] = kept
    .map((j) => {
      const g = jobAgg.get(j.key) ?? emptyAgg();
      const fm = j.finishedItemId ? metas.get(j.finishedItemId) : undefined;
      const output = clean(j.batches.reduce((s, b) => s + num(b.qtyProduced), 0));
      const jc = j.type === "JOBCARD" ? jobcards.get(j.id) : undefined;
      const codes = new Set<string>();
      for (const b of j.batches) {
        const id = b.bomId ?? jc?.bomId ?? activeBomCache.get(b.itemId) ?? null;
        if (id && bomCodes.has(id)) codes.add(bomCodes.get(id)!);
      }
      const projectId = j.projectId ?? (project && projectMatch(j) ? project.id : null);
      return {
        jobKey: j.key,
        jobType: j.type,
        jobId: j.id,
        jobNo: j.no,
        jobHref: j.href,
        status: j.status,
        projectId,
        projectCode: projectId ? projects.get(projectId) ?? null : null,
        finishedItemId: j.finishedItemId,
        finishedCode: fm?.code ?? null,
        finishedName: fm?.name ?? null,
        output,
        rejected: clean(j.batches.reduce((s, b) => s + num(b.qtyRejected), 0)),
        scrap: clean(j.batches.reduce((s, b) => s + num(b.qtyScrap), 0)),
        batches: j.batches.length,
        bomCodes: [...codes].sort(),
        standardValue: r2(g.std),
        allowedValue: r2(g.allowed),
        actualValue: r2(g.actual),
        varianceValue: r2(g.variance),
        wastagePct: g.std > 0 ? r2(((g.actual - g.std) / g.std) * 100) : null,
        overLines: g.over,
        noOutput: output < EPS && g.consumed >= EPS,
        noOutputValue: r2(g.noOutput),
        warnings: [...(warnings.get(j.key) ?? [])],
      };
    })
    // With a component filter only the jobs that have a line for it are listed.
    .filter((j) => (params.componentId ? jobsWithLines.has(j.jobKey) : j.output > 0 || jobsWithLines.has(j.jobKey)))
    .sort((a, b) => a.jobNo.localeCompare(b.jobNo));

  const groupBy = (keyOf: (j: VarianceJob) => string | null, labelOf: (j: VarianceJob) => string, hrefOf: (j: VarianceJob) => string | null, withOutput: boolean): VarianceGroup[] => {
    const m = new Map<string, VarianceGroup>();
    for (const j of outJobs) {
      const k = keyOf(j);
      // Roll-ups compare like for like: jobs with no good output in the period are left out.
      if (!k || j.output < EPS) continue;
      const g = m.get(k) ?? { key: k, label: labelOf(j), href: hrefOf(j), jobs: 0, output: withOutput ? 0 : null, standardValue: 0, actualValue: 0, varianceValue: 0, wastagePct: null };
      g.jobs += 1;
      if (g.output !== null) g.output = clean(g.output + j.output);
      g.standardValue = r2(g.standardValue + j.standardValue);
      g.actualValue = r2(g.actualValue + j.actualValue);
      g.varianceValue = r2(g.varianceValue + j.varianceValue);
      m.set(k, g);
    }
    return [...m.values()]
      .map((g) => ({ ...g, wastagePct: g.standardValue > 0 ? r2(((g.actualValue - g.standardValue) / g.standardValue) * 100) : null }))
      .sort((a, b) => b.varianceValue - a.varianceValue || a.label.localeCompare(b.label));
  };

  const matched = outLines.filter((l) => l.status !== "NO_OUTPUT");
  const std = matched.reduce((s, l) => s + l.standardValue, 0);
  const act = matched.reduce((s, l) => s + l.actualValue, 0);
  return {
    from: range.from,
    to: range.to,
    lines: outLines,
    jobs: outJobs,
    byFinishedItem: groupBy(
      (j) => (j.finishedItemId ? String(j.finishedItemId) : null),
      (j) => `${j.finishedCode ?? ""} · ${j.finishedName ?? ""}`,
      (j) => (j.finishedItemId ? `/items/${j.finishedItemId}` : null),
      true,
    ),
    byProject: groupBy(
      (j) => (j.projectId ? String(j.projectId) : null),
      (j) => j.projectCode ?? `Project #${j.projectId}`,
      (j) => (j.projectId ? `/pm/projects/${j.projectId}` : null),
      false,
    ),
    totals: {
      jobs: outJobs.length,
      lines: outLines.length,
      overLines: outLines.filter((l) => l.status === "OVER" || l.status === "NOT_IN_BOM").length,
      standardValue: r2(std),
      allowedValue: r2(matched.reduce((s, l) => s + l.allowedValue, 0)),
      actualValue: r2(act),
      varianceValue: r2(matched.reduce((s, l) => s + l.varianceValue, 0)),
      wastagePct: std > 0 ? r2(((act - std) / std) * 100) : null,
      noOutputJobs: outJobs.filter((j) => j.noOutput).length,
      noOutputValue: r2(outLines.reduce((s, l) => s + (l.status === "NO_OUTPUT" ? l.actualValue : 0), 0)),
    },
  };
}

/* ───────────────────────── inventory planning ───────────────────────── */

export const SLOW_DAYS = 90;
export const DEAD_DAYS = 180;

export type MovementClass = "ACTIVE" | "SLOW" | "DEAD" | "NO_STOCK";

export const MOVEMENT_CLASS_LABELS: Readonly<Record<MovementClass, string>> = {
  ACTIVE: "Moving",
  SLOW: "Slow moving",
  DEAD: "Dead stock",
  NO_STOCK: "No stock",
};

/** Categories whose inward rows count as movement (a receipt, opening, output or return). */
const RECEIPT_MOVES = new Set<StockRefCategory>(["OPENING", "RECEIPT", "PRODUCTION", "RETURN"]);
/** Categories whose outward rows count as movement (an issue, consumption or dispatch). */
const ISSUE_MOVES = new Set<StockRefCategory>(["ISSUE", "PRODUCTION", "OUTWARD"]);

/** Open purchase-order statuses for the on-order quantity. */
export const OPEN_PO_STATUSES = ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED"] as const;
/** Requisition statuses whose unordered quantity is still expected to be bought. */
export const OPEN_INDENT_STATUSES = ["PENDING_APPROVAL", "APPROVED"] as const;

export type PlanningParams = ItemFilter & {
  movementClass?: MovementClass | null;
  reorderOnly?: boolean;
  includeInactive?: boolean;
};

export type PlanningRow = {
  itemId: number;
  code: string;
  name: string;
  type: string;
  category: string | null;
  uom: string | null;
  isActive: boolean;
  onHand: number;
  reserved: number;
  atp: number;
  minStock: number;
  reorderQty: number | null;
  maxStock: number | null;
  leadTimeDays: number | null;
  /** Open purchase-order quantity still to be received. */
  onOrder: number;
  /** Approved / pending indent quantity not yet on a PO. */
  openIndent: number;
  lastReceipt: string | null;
  lastIssue: string | null;
  /** Latest receipt or issue; any ledger row when the item only ever moved between stores. */
  lastMovement: string | null;
  daysIdle: number | null;
  movementClass: MovementClass;
  /** ATP at or below the minimum level (or negative). */
  needsReorder: boolean;
  /** max(reorderQty, minStock − ATP) when it needs reordering, else 0. */
  suggested: number;
  /** The suggestion after open POs and indents: max(reorderQty, minStock − (ATP + on order + indented)). */
  toOrder: number;
  rate: number;
  value: number;
  preferredVendorId: number | null;
  preferredVendor: string | null;
};

export type InventoryPlanning = {
  asOf: string;
  rows: PlanningRow[];
  totals: {
    items: number;
    stockValue: number;
    slow: number; slowValue: number;
    dead: number; deadValue: number;
    reorder: number;
  };
};

export async function inventoryPlanning(params: PlanningParams = {}, db: DbClient = prisma, now: Date = new Date()): Promise<InventoryPlanning> {
  const today = todayISO(now);
  const allowed = await allowedItems(params, db);
  const items = await db.item.findMany({
    where: {
      type: { not: "SERVICE" },
      ...(params.includeInactive ? {} : { isActive: true }),
      ...(allowed ? { id: { in: [...allowed] } } : {}),
    },
    select: {
      ...ITEM_META_SELECT,
      minStock: true, reorderQty: true, maxStock: true, leadTimeDays: true,
      preferredVendorId: true, preferredVendor: { select: { name: true } },
    },
    orderBy: { code: "asc" },
  });
  // Inactive items still holding stock are dead-stock candidates: always include them.
  let list = items;
  if (!params.includeInactive) {
    const stocked = await db.stockLedger.groupBy({ by: ["itemId"], _sum: { qtyIn: true, qtyOut: true } });
    const withStock = new Set(stocked.filter((g) => num(g._sum.qtyIn) - num(g._sum.qtyOut) > EPS).map((g) => g.itemId));
    const listed = new Set(items.map((i) => i.id));
    const extraIds = ids([...withStock].filter((id) => !listed.has(id) && (!allowed || allowed.has(id))));
    if (extraIds.length) {
      const extra = await db.item.findMany({
        where: { id: { in: extraIds }, type: { not: "SERVICE" } },
        select: {
          ...ITEM_META_SELECT,
          minStock: true, reorderQty: true, maxStock: true, leadTimeDays: true,
          preferredVendorId: true, preferredVendor: { select: { name: true } },
        },
      });
      list = [...items, ...extra].sort((a, b) => a.code.localeCompare(b.code));
    }
  }
  const itemIds = list.map((i) => i.id);
  const atp = await atpSummary(itemIds, db);
  const onHandRows = await db.stockLedger.groupBy({ by: ["itemId"], where: { itemId: { in: itemIds } }, _sum: { qtyIn: true, qtyOut: true } });
  const onHand = new Map(onHandRows.map((g) => [g.itemId, num(g._sum.qtyIn) - num(g._sum.qtyOut)]));
  const lastIn = await db.stockLedger.groupBy({ by: ["itemId", "refType"], where: { itemId: { in: itemIds }, qtyIn: { gt: 0 } }, _max: { date: true } });
  const lastOut = await db.stockLedger.groupBy({ by: ["itemId", "refType"], where: { itemId: { in: itemIds }, qtyOut: { gt: 0 } }, _max: { date: true } });
  const lastAny = await db.stockLedger.groupBy({ by: ["itemId"], where: { itemId: { in: itemIds } }, _max: { date: true } });
  const maxInto = (map: Map<number, Date>, itemId: number, d: Date | null | undefined) => {
    if (!d) return;
    const cur = map.get(itemId);
    if (!cur || d.getTime() > cur.getTime()) map.set(itemId, d);
  };
  const receipt = new Map<number, Date>();
  const issue = new Map<number, Date>();
  for (const g of lastIn) if (RECEIPT_MOVES.has(refCategory(g.refType))) maxInto(receipt, g.itemId, g._max.date);
  for (const g of lastOut) if (ISSUE_MOVES.has(refCategory(g.refType))) maxInto(issue, g.itemId, g._max.date);
  const anyMove = new Map<number, Date>();
  for (const g of lastAny) maxInto(anyMove, g.itemId, g._max.date);

  const poLines = await db.purchaseOrderLine.findMany({
    where: { itemId: { in: itemIds }, po: { status: { in: [...OPEN_PO_STATUSES] } } },
    select: { itemId: true, qty: true, qtyReceived: true, qtyShortClosed: true },
  });
  const onOrder = new Map<number, number>();
  for (const l of poLines) {
    const open = num(l.qty) - num(l.qtyReceived) - num(l.qtyShortClosed);
    if (open > EPS) onOrder.set(l.itemId, (onOrder.get(l.itemId) ?? 0) + open);
  }
  const reqLines = await db.purchaseRequisitionLine.findMany({
    where: { itemId: { in: itemIds }, requisition: { status: { in: [...OPEN_INDENT_STATUSES] } } },
    select: { itemId: true, qty: true, orderedQty: true },
  });
  const indent = new Map<number, number>();
  for (const l of reqLines) {
    const open = num(l.qty) - num(l.orderedQty);
    if (open > EPS) indent.set(l.itemId, (indent.get(l.itemId) ?? 0) + open);
  }
  const rates = await ratesOf(itemIds, db);

  const rows: PlanningRow[] = list.map((i) => {
    const a = atp.get(i.id);
    const qty = clean(onHand.get(i.id) ?? 0);
    const available = clean(a?.atp ?? 0);
    const minStock = num(i.minStock);
    const reorderQty = i.reorderQty === null ? null : num(i.reorderQty);
    const lr = receipt.get(i.id);
    const li = issue.get(i.id);
    const lm = lr && li ? (lr.getTime() > li.getTime() ? lr : li) : lr ?? li ?? anyMove.get(i.id) ?? null;
    const lastMovement = lm ? istDay(lm) : null;
    const daysIdle = lastMovement ? Math.max(0, daysBetween(lastMovement, today)) : null;
    let movementClass: MovementClass = "NO_STOCK";
    if (qty > EPS) {
      movementClass = daysIdle === null || daysIdle > DEAD_DAYS ? "DEAD" : daysIdle > SLOW_DAYS ? "SLOW" : "ACTIVE";
    }
    const order = clean(onOrder.get(i.id) ?? 0);
    const openIndent = clean(indent.get(i.id) ?? 0);
    const below = (level: number) => (minStock > 0 && level <= minStock + EPS) || level < -EPS;
    const need = (level: number) => r3(Math.max(reorderQty ?? 0, minStock - level, 0));
    let suggested = i.isActive && below(available) ? need(available) : 0;
    if (suggested < EPS) suggested = 0;
    const projected = available + order + openIndent;
    let toOrder = suggested > 0 && below(projected) ? need(projected) : 0;
    if (toOrder < EPS) toOrder = 0;
    const rate = rates.get(i.id) ?? 0;
    return {
      itemId: i.id,
      code: i.code,
      name: i.name,
      type: i.type,
      category: i.category?.name ?? null,
      uom: i.uom?.code ?? null,
      isActive: i.isActive,
      onHand: qty,
      reserved: clean(a?.reserved ?? 0),
      atp: available,
      minStock,
      reorderQty,
      maxStock: i.maxStock === null ? null : num(i.maxStock),
      leadTimeDays: i.leadTimeDays ?? null,
      onOrder: order,
      openIndent,
      lastReceipt: lr ? istDay(lr) : null,
      lastIssue: li ? istDay(li) : null,
      lastMovement,
      daysIdle,
      movementClass,
      needsReorder: suggested > 0,
      suggested,
      toOrder,
      rate,
      value: r2(Math.max(0, qty) * rate),
      preferredVendorId: i.preferredVendorId ?? null,
      preferredVendor: i.preferredVendor?.name ?? null,
    };
  });
  const filtered = rows.filter((r) =>
    (!params.movementClass || r.movementClass === params.movementClass) && (!params.reorderOnly || r.needsReorder));
  const sum = (xs: PlanningRow[]) => r2(xs.reduce((s, r) => s + r.value, 0));
  const slow = filtered.filter((r) => r.movementClass === "SLOW");
  const dead = filtered.filter((r) => r.movementClass === "DEAD");
  return {
    asOf: today,
    rows: filtered,
    totals: {
      items: filtered.length,
      stockValue: sum(filtered),
      slow: slow.length,
      slowValue: sum(slow),
      dead: dead.length,
      deadValue: sum(dead),
      reorder: filtered.filter((r) => r.needsReorder).length,
    },
  };
}

/* ───────────────────────── historical (month-end) rates ───────────────────────── */

/**
 * Weighted-average accepted GRN rate of each item as it stood at each of `ends` (exclusive instants,
 * e.g. the first day of the next month): accepted lines (qtyAccepted > 0, rate > 0) of ACCEPTED GRNs
 * dated before the end, rounded to 4 decimals like journal.ts itemValuationRate. An item with no GRN
 * by then falls back to its current non-GRN unit value (purchase rate, standard cost, approved BOM
 * roll-up; lib/valuation). Returns a lookup `(itemId, endIndex) → rate`.
 */
export async function monthEndRates(
  itemIds: readonly number[],
  ends: readonly Date[],
  db: DbClient = prisma,
): Promise<(itemId: number, endIndex: number) => number> {
  const list = ids(itemIds);
  if (!list.length || !ends.length) return () => 0;
  const last = Math.max(...ends.map((d) => d.getTime()));
  const byItem = new Map<number, { t: number; q: number; v: number }[]>();
  const items = new Map<number, { purchaseRate: number; standardCost: number }>();
  for (const part of chunk(list)) {
    const lines = await db.grnLine.findMany({
      where: { itemId: { in: part }, qtyAccepted: { gt: 0 }, rate: { gt: 0 }, grn: { is: { status: "ACCEPTED", date: { lt: new Date(last) } } } },
      select: { itemId: true, qtyAccepted: true, rate: true, grn: { select: { date: true } } },
    });
    for (const l of lines) {
      const arr = byItem.get(l.itemId) ?? [];
      arr.push({ t: l.grn.date.getTime(), q: num(l.qtyAccepted), v: num(l.qtyAccepted) * num(l.rate) });
      byItem.set(l.itemId, arr);
    }
    for (const i of await db.item.findMany({ where: { id: { in: part } }, select: { id: true, purchaseRate: true, standardCost: true } })) {
      items.set(i.id, { purchaseRate: num(i.purchaseRate), standardCost: num(i.standardCost) });
    }
  }
  const unit = await itemUnitValues(list, db);
  const fallback = new Map<number, number>();
  for (const id of list) {
    const u = unit.get(id);
    const it = items.get(id);
    if (u && u.source !== "GRN_AVERAGE") fallback.set(id, num(u.rate));
    else fallback.set(id, it && it.purchaseRate > 0 ? it.purchaseRate : it && it.standardCost > 0 ? it.standardCost : 0);
  }
  const endTimes = ends.map((d) => d.getTime());
  const table = new Map<number, number[]>();
  for (const [id, arr] of byItem) {
    arr.sort((a, b) => a.t - b.t);
    const rates: number[] = [];
    for (const end of endTimes) {
      let q = 0;
      let v = 0;
      for (const x of arr) {
        if (x.t >= end) break;
        q += x.q;
        v += x.v;
      }
      rates.push(q > 0 && v > 0 ? Math.round((v / q) * 10000) / 10000 : fallback.get(id) ?? 0);
    }
    table.set(id, rates);
  }
  return (itemId, endIndex) => {
    const row = table.get(itemId);
    if (row && endIndex >= 0 && endIndex < row.length) return row[endIndex];
    return fallback.get(itemId) ?? 0;
  };
}
