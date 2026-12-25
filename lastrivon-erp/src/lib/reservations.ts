/**
 * Stock reservations and available-to-promise (ATP) — round 3, module A3 (reservationsAndMr).
 *
 * The exported names and signatures were fixed by the S0 contract stub; callers in other modules
 * (work-order release, issue slips, dispatch, transfers, planning) rely on them.
 *
 * Definitions (all quantities in the item's stock unit, rounded to 3 decimals):
 * - physical: the ledger balance. For one warehouse, its balance whatever its kind; for "any"
 *   (warehouseId null), the sum over ACTIVE nettable warehouses only (WIP, QC hold and rejection
 *   stores never count as available — lib/warehouseKind isNettable).
 * - held: stock of lot-tracked items sitting in lots that cannot be promised (QUARANTINE, ON_HOLD,
 *   REJECTED, EXPIRED). Always 0 for items without lots, so for them ATP = physical - reserved.
 * - reserved: open quantity (qty - consumedQty) of ACTIVE reservations, except the `exclude` refs.
 *   A reservation with warehouseId null floats: it may be met from any nettable warehouse.
 *   For one nettable warehouse W the reserved figure is "effective": the reservations pinned to W
 *   plus the share of other reservations W must cover because the item's free stock elsewhere
 *   cannot (so physical - held - reserved is exactly what may still leave W).
 * - ATP (any)   = physical - held - reserved
 *   ATP (W)     = min(physical(W) - held(W) - pinned(W), ATP (any))   for a nettable W
 *   ATP (W)     = physical(W) - held(W) - pinned(W)                   for WIP / QC hold / rejected
 *   ATP may be negative when reservations exceed stock (stock left through a flow that does not
 *   check reservations); `reserve` then reserves nothing and `assertAvailable` refuses.
 *
 * Rules:
 * - `reserve` never reserves beyond ATP; with `allowShort` it reserves what is free and reports the
 *   rest as `short`, otherwise 409.
 * - `consume` is FIFO over the ref's ACTIVE reservations of the item; a fully used one is CONSUMED.
 * - `releaseFor` releases every ACTIVE reservation of a ref (RELEASED + reason).
 * - `assertAvailable` is a no-op when no ACTIVE reservation of another ref exists for the item, so
 *   every legacy flow behaves exactly as before reservations existed; otherwise 409
 *   "Only X of ITEM is available to promise in WH (Y reserved for DOC)".
 * These helpers do not write audit rows: the calling document action audits (like postMovement).
 */
import type { Prisma, ReservationRef } from "@prisma/client";
import type { SessionUser } from "./auth";
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { fmtQty } from "./format";
import { effectiveKind, isNettable, type WarehouseKindKey } from "./warehouseKindMeta";

export type ReservationRefType = ReservationRef;

/** A document whose own reservations do not count against it. */
export type ReservationExclude = { refType: ReservationRefType; refId: number };

/** One ref, or several (e.g. a work order's material requirement and its project). */
export type ReservationExcludeArg = ReservationExclude | readonly ReservationExclude[] | null | undefined;

export type ReserveInput = {
  itemId: number;
  /** null / omitted = reserve against any nettable warehouse. */
  warehouseId?: number | null;
  qty: number;
  refType: ReservationRefType;
  refId: number;
  projectId?: number | null;
  notes?: string | null;
  /** Reserve what is available and report the rest as `short` instead of refusing (409). */
  allowShort?: boolean;
};

export type ReserveResult = {
  reserved: number;
  short: number;
  /** Id of the reservation row created (absent when nothing could be reserved). */
  reservationId?: number | null;
};

export type ConsumeInput = { refType: ReservationRefType; refId: number; itemId: number; qty: number };

export type AssertAvailableInput = {
  itemId: number;
  warehouseId: number | null;
  qty: number;
  /** The document being posted (its own reservations are not "someone else's"). One ref or several. */
  exclude?: ReservationExcludeArg;
  /** Item label for the message (defaults to the item code). */
  label?: string;
};

export const RESERVATION_REF_TYPES = ["MATERIAL_REQUIREMENT", "JOBCARD", "SALES_ORDER", "PROJECT", "MANUAL"] as const satisfies readonly ReservationRef[];

/**
 * Named reservation refs. Callers write `refType: RES_REF.MR` rather than a string literal, so the
 * stock-ledger refType registry check (which scans `refType:` literals) never mistakes a
 * reservation ref for a stock movement type.
 */
export const RES_REF = {
  MR: "MATERIAL_REQUIREMENT",
  JOBCARD: "JOBCARD",
  SALES_ORDER: "SALES_ORDER",
  PROJECT: "PROJECT",
  MANUAL: "MANUAL",
} as const satisfies Record<string, ReservationRef>;

export const RESERVATION_REF_LABELS: Record<ReservationRefType, string> = {
  MATERIAL_REQUIREMENT: "Material requirement",
  JOBCARD: "Work order",
  SALES_ORDER: "Sales order",
  PROJECT: "Project",
  MANUAL: "Manual hold",
};

/** Lot statuses whose stock cannot be promised (it is still on the ledger). */
export const HELD_LOT_STATUSES = ["QUARANTINE", "ON_HOLD", "REJECTED", "EXPIRED"] as const;

const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function excludeList(exclude: ReservationExcludeArg): ReservationExclude[] {
  if (!exclude) return [];
  const list = Array.isArray(exclude) ? (exclude as readonly ReservationExclude[]) : [exclude as ReservationExclude];
  return list.filter((e) => e && typeof e.refId === "number" && Number.isSafeInteger(e.refId) && typeof e.refType === "string");
}

const refKey = (refType: string, refId: number) => `${refType}:${refId}`;

/** Prisma filter: ACTIVE reservations of the item(s) that belong to none of the excluded refs. */
function activeWhere(itemFilter: Prisma.StockReservationWhereInput, exclude: ReservationExclude[]): Prisma.StockReservationWhereInput {
  return {
    ...itemFilter,
    status: "ACTIVE",
    ...(exclude.length ? { NOT: exclude.map((e) => ({ refType: e.refType, refId: e.refId })) } : {}),
  };
}

/* ───────────────────────── ATP engine (one implementation for every figure) ───────────────────────── */

export type WarehouseAtp = {
  warehouseId: number;
  code: string;
  name: string;
  kind: WarehouseKindKey;
  active: boolean;
  /** Counts towards available stock (active and of a nettable kind). */
  nettable: boolean;
  physical: number;
  held: number;
  /** Reservations pinned to this warehouse. */
  pinned: number;
  /** Effective reserved figure (pinned + the floating share this warehouse must cover). */
  reserved: number;
  atp: number;
};

export type ItemAtp = {
  itemId: number;
  /** Physical stock in active nettable warehouses. */
  physical: number;
  /** Part of `physical` held in quarantined / on-hold / rejected / expired lots. */
  held: number;
  /** All ACTIVE reservations (any warehouse), except the excluded refs. */
  reserved: number;
  /** Reservations with no warehouse (met from any nettable store); included in `reserved`. */
  floating: number;
  /** physical - held - reserved (may be negative when over-reserved). */
  atp: number;
  /** Every warehouse with stock or a pinned reservation: nettable ones first, then by code. */
  warehouses: WarehouseAtp[];
};

type WhRow = { id: number; code: string; name: string; kind: string; isActive: boolean };

type RawInputs = {
  whs: Map<number, WhRow>;
  ledger: Map<number, Map<number, number>>;
  held: Map<number, Map<number, number>>;
  res: Map<number, { warehouseId: number | null; open: number }[]>;
};

function bump(map: Map<number, Map<number, number>>, itemId: number, warehouseId: number, qty: number) {
  let inner = map.get(itemId);
  if (!inner) {
    inner = new Map();
    map.set(itemId, inner);
  }
  inner.set(warehouseId, (inner.get(warehouseId) ?? 0) + qty);
}

async function loadInputs(itemIds: number[] | "all", db: DbClient, exclude: ReservationExclude[]): Promise<RawInputs> {
  const itemWhere = itemIds === "all" ? {} : { itemId: { in: itemIds } };
  // Sequential on purpose: queries inside an interactive transaction must not run in parallel.
  const whRows = await db.warehouse.findMany({ select: { id: true, code: true, name: true, kind: true, isActive: true } });
  const ledgerRows = await db.stockLedger.groupBy({ by: ["itemId", "warehouseId"], where: itemWhere, _sum: { qtyIn: true, qtyOut: true } });
  const heldRows = await db.lotMovement.groupBy({
    by: ["itemId", "warehouseId"],
    where: { ...itemWhere, lot: { is: { status: { in: [...HELD_LOT_STATUSES] } } } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const resRows = await db.stockReservation.findMany({
    where: activeWhere(itemIds === "all" ? {} : { itemId: { in: itemIds } }, exclude),
    select: { itemId: true, warehouseId: true, qty: true, consumedQty: true },
  });

  const ledger = new Map<number, Map<number, number>>();
  for (const r of ledgerRows) bump(ledger, r.itemId, r.warehouseId, num(r._sum.qtyIn) - num(r._sum.qtyOut));
  const held = new Map<number, Map<number, number>>();
  for (const r of heldRows) {
    if (!r.warehouseId) continue; // a lot movement without a warehouse cannot be placed
    bump(held, r.itemId, r.warehouseId, num(r._sum.qtyIn) - num(r._sum.qtyOut));
  }
  const res = new Map<number, { warehouseId: number | null; open: number }[]>();
  for (const r of resRows) {
    const open = num(r.qty) - num(r.consumedQty);
    if (open <= EPS) continue;
    const list = res.get(r.itemId) ?? [];
    list.push({ warehouseId: r.warehouseId, open });
    res.set(r.itemId, list);
  }
  return { whs: new Map(whRows.map((w) => [w.id, w])), ledger, held, res };
}

function computeItem(itemId: number, inp: RawInputs): ItemAtp {
  const ledger = inp.ledger.get(itemId) ?? new Map<number, number>();
  const heldMap = inp.held.get(itemId) ?? new Map<number, number>();
  const resList = inp.res.get(itemId) ?? [];

  const pinned = new Map<number, number>();
  let floating = 0;
  let reservedTotal = 0;
  for (const r of resList) {
    reservedTotal += r.open;
    if (r.warehouseId) pinned.set(r.warehouseId, (pinned.get(r.warehouseId) ?? 0) + r.open);
    else floating += r.open;
  }

  const ids = new Set<number>([...ledger.keys(), ...pinned.keys()]);
  type Draft = Omit<WarehouseAtp, "reserved" | "atp">;
  const drafts: Draft[] = [];
  let physical = 0;
  let held = 0;
  for (const id of ids) {
    const w = inp.whs.get(id);
    const kind = effectiveKind({ kind: w?.kind ?? null, code: w?.code ?? null });
    const active = Boolean(w?.isActive);
    const nettable = Boolean(w) && active && isNettable(kind);
    const phys = r3(ledger.get(id) ?? 0);
    const h = r3(Math.min(Math.max(0, heldMap.get(id) ?? 0), Math.max(0, phys)));
    if (nettable) {
      physical += phys;
      held += h;
    }
    drafts.push({
      warehouseId: id,
      code: w?.code ?? `#${id}`,
      name: w?.name ?? `Warehouse #${id}`,
      kind,
      active,
      nettable,
      physical: phys,
      held: h,
      pinned: r3(pinned.get(id) ?? 0),
    });
  }
  physical = r3(physical);
  held = r3(held);
  reservedTotal = r3(reservedTotal);
  const atpAny = r3(physical - held - reservedTotal);

  const warehouses: WarehouseAtp[] = drafts.map((d) => {
    const own = r3(d.physical - d.held - d.pinned);
    if (!d.nettable) return { ...d, reserved: d.pinned, atp: own };
    const atp = r3(Math.min(own, atpAny));
    return { ...d, reserved: r3(d.physical - d.held - atp), atp };
  });
  warehouses.sort((a, b) => Number(b.nettable) - Number(a.nettable) || a.code.localeCompare(b.code));

  return { itemId, physical, held, reserved: reservedTotal, floating: r3(floating), atp: atpAny, warehouses };
}

function emptyAtp(itemId: number): ItemAtp {
  return { itemId, physical: 0, held: 0, reserved: 0, floating: 0, atp: 0, warehouses: [] };
}

/**
 * ATP figures for many items at once (lists, MR lines, availability screen). Pass "all" for every
 * item with stock or a reservation. Items with neither get zero figures when asked for by id.
 */
export async function atpSummary(
  itemIds: number[] | "all",
  db: DbClient = prisma,
  exclude?: ReservationExcludeArg,
): Promise<Map<number, ItemAtp>> {
  const ids = itemIds === "all" ? "all" : [...new Set(itemIds.filter((x) => Number.isSafeInteger(x) && x > 0))];
  const out = new Map<number, ItemAtp>();
  if (ids !== "all" && !ids.length) return out;
  const inp = await loadInputs(ids, db, excludeList(exclude));
  const all = ids === "all" ? new Set<number>([...inp.ledger.keys(), ...inp.res.keys()]) : new Set(ids);
  for (const id of all) out.set(id, computeItem(id, inp));
  return out;
}

/** ATP breakdown of one item (every warehouse), the excluded refs not counted as reserved. */
export async function itemAtp(itemId: number, db: DbClient = prisma, exclude?: ReservationExcludeArg): Promise<ItemAtp> {
  return (await atpSummary([itemId], db, exclude)).get(itemId) ?? emptyAtp(itemId);
}

/** The figures for one warehouse, or the item-level "any nettable warehouse" figures for null. */
function pick(a: ItemAtp, warehouseId: number | null): { physical: number; held: number; reserved: number; atp: number } {
  if (warehouseId === null || warehouseId === undefined) return a;
  const w = a.warehouses.find((x) => x.warehouseId === warehouseId);
  if (w) return w;
  // No stock and nothing pinned there: nothing can leave it.
  return { physical: 0, held: 0, reserved: 0, atp: Math.min(0, a.atp) };
}

/* ───────────────────────── contract functions ───────────────────────── */

export async function physicalQty(itemId: number, warehouseId: number | null, db: DbClient = prisma): Promise<number> {
  if (warehouseId !== null && warehouseId !== undefined) {
    const agg = await db.stockLedger.aggregate({ where: { itemId, warehouseId }, _sum: { qtyIn: true, qtyOut: true } });
    return r3(num(agg._sum.qtyIn) - num(agg._sum.qtyOut));
  }
  return (await itemAtp(itemId, db)).physical;
}

export async function reservedQty(
  itemId: number,
  warehouseId: number | null,
  db: DbClient = prisma,
  exclude?: ReservationExcludeArg,
): Promise<number> {
  return pick(await itemAtp(itemId, db, exclude), warehouseId).reserved;
}

/** physical - held - reserved (see the header); held is 0 for items without lots. */
export async function availableToPromise(
  itemId: number,
  warehouseId: number | null,
  db: DbClient = prisma,
  exclude?: ReservationExcludeArg,
): Promise<number> {
  return pick(await itemAtp(itemId, db, exclude), warehouseId).atp;
}

function assertQty(qty: unknown, label = "Quantity"): number {
  const n = Number(qty);
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(`${label} must be greater than zero`, 422);
  if (n > 1e9) throw new HttpError(`${label} is too large`, 422);
  return r3(n);
}

async function warehouseLabel(warehouseId: number | null, db: DbClient): Promise<string> {
  if (!warehouseId) return "any store";
  const w = await db.warehouse.findUnique({ where: { id: warehouseId }, select: { code: true } });
  return w?.code ?? `warehouse #${warehouseId}`;
}

/**
 * Check a reservation target: the item must be an active stocked item and the warehouse (when
 * given) an active store whose stock counts as available.
 */
export async function assertReservable(
  db: DbClient,
  itemId: number,
  warehouseId: number | null | undefined,
): Promise<{ item: { id: number; code: string; name: string }; warehouse: { id: number; code: string } | null }> {
  const item = await db.item.findUnique({ where: { id: itemId }, select: { id: true, code: true, name: true, type: true, isActive: true } });
  if (!item) throw new HttpError("Item not found", 404);
  if (!item.isActive) throw new HttpError(`${item.code} is inactive — it cannot be reserved`, 422);
  if (item.type === "SERVICE") throw new HttpError(`${item.code} is a service item — there is no stock to reserve`, 422);
  if (!warehouseId) return { item, warehouse: null };
  const w = await db.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true, code: true, kind: true, isActive: true } });
  if (!w) throw new HttpError("Warehouse not found", 404);
  if (!w.isActive) throw new HttpError(`Warehouse ${w.code} is inactive`, 422);
  if (!isNettable(effectiveKind(w))) {
    throw new HttpError(`Stock in ${w.code} (shop floor, QC hold or rejection store) is not available — reserve from a store`, 422);
  }
  return { item, warehouse: { id: w.id, code: w.code } };
}

export async function reserve(tx: DbClient, input: ReserveInput, user: SessionUser): Promise<ReserveResult> {
  const qty = assertQty(input.qty);
  if (!Number.isSafeInteger(input.refId) || input.refId < 0) throw new HttpError("Invalid reservation reference", 422);
  const warehouseId = input.warehouseId ?? null;
  const { item, warehouse } = await assertReservable(tx, input.itemId, warehouseId);
  const atp = await availableToPromise(item.id, warehouseId, tx);
  const free = Math.max(0, atp);
  const take = r3(Math.min(qty, free));
  if (take < qty - EPS && !input.allowShort) {
    const where = warehouse?.code ?? "any store";
    throw new HttpError(`Only ${fmtQty(free)} of ${item.code} is available to promise in ${where}; ${fmtQty(qty)} was asked for`, 409);
  }
  if (take <= EPS) return { reserved: 0, short: qty, reservationId: null };
  const row = await tx.stockReservation.create({
    data: {
      itemId: item.id,
      warehouseId,
      qty: take,
      refType: input.refType,
      refId: input.refId,
      projectId: input.projectId ?? null,
      notes: input.notes ? String(input.notes).slice(0, 500) : null,
      createdById: Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : null,
    },
    select: { id: true },
  });
  await syncIfRequirement(tx, input.refType, input.refId);
  return { reserved: take, short: r3(qty - take), reservationId: row.id };
}

/* ───────────────────────── material-requirement line figures ───────────────────────── */

/**
 * Recompute a material requirement's line figures from its reservations: reservedQty = open
 * quantity of its ACTIVE MATERIAL_REQUIREMENT reservations of the item; shortQty = required −
 * issued − reserved (0 once the MR is cancelled or closed; a planning MR keeps the shortQty its
 * project sync sets). Idempotent. It lives here so that every reservation change of an MR ref —
 * release, consume, hand-over — keeps the lines in step whoever makes it (a work-order or project
 * cancel calling releaseFor directly); lib/materialRequirements re-exports it.
 */
export async function syncRequirementLines(tx: DbClient, mrId: number): Promise<void> {
  const mr = await tx.materialRequirement.findUnique({
    where: { id: mrId },
    select: { source: true, status: true, lines: { select: { id: true, itemId: true, requiredQty: true, issuedQty: true, reservedQty: true, shortQty: true } } },
  });
  if (!mr) return;
  const rows = await tx.stockReservation.groupBy({
    by: ["itemId"],
    where: { refType: RES_REF.MR, refId: mrId, status: "ACTIVE" },
    _sum: { qty: true, consumedQty: true },
  });
  const open = new Map(rows.map((r) => [r.itemId, r3(num(r._sum.qty) - num(r._sum.consumedQty))]));
  const closed = mr.status === "CANCELLED" || mr.status === "CLOSED";
  for (const l of mr.lines) {
    const reservedQty = r3(open.get(l.itemId) ?? 0);
    const shortQty = closed
      ? 0
      : mr.source === "BOM_APPROVAL"
        ? num(l.shortQty)
        : Math.max(0, r3(num(l.requiredQty) - num(l.issuedQty) - reservedQty));
    if (Math.abs(reservedQty - num(l.reservedQty)) > EPS || Math.abs(shortQty - num(l.shortQty)) > EPS) {
      await tx.materialRequirementLine.update({ where: { id: l.id }, data: { reservedQty, shortQty } });
    }
  }
}

async function syncIfRequirement(tx: DbClient, refType: string, refId: number): Promise<void> {
  if (refType === RES_REF.MR) await syncRequirementLines(tx, refId);
}

/** Returns the quantity actually consumed from the ref's reservations. */
export async function consume(tx: DbClient, input: ConsumeInput): Promise<number> {
  const qty = Number(input.qty);
  if (!Number.isFinite(qty) || qty <= EPS) return 0;
  const rows = await tx.stockReservation.findMany({
    where: { refType: input.refType, refId: input.refId, itemId: input.itemId, status: "ACTIVE" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, qty: true, consumedQty: true },
  });
  let left = r3(qty);
  let used = 0;
  for (const r of rows) {
    if (left <= EPS) break;
    const total = num(r.qty);
    const done = num(r.consumedQty);
    const open = r3(total - done);
    if (open <= EPS) continue;
    const take = r3(Math.min(open, left));
    const full = take >= open - EPS;
    const claim = await tx.stockReservation.updateMany({
      where: { id: r.id, status: "ACTIVE" },
      data: full ? { consumedQty: total, status: "CONSUMED" } : { consumedQty: r3(done + take) },
    });
    if (claim.count !== 1) throw new HttpError("A stock reservation changed while it was being used — refresh and try again", 409);
    left = r3(left - take);
    used = r3(used + take);
  }
  if (used > EPS) await syncIfRequirement(tx, input.refType, input.refId);
  return used;
}

/** Returns the number of reservations released. */
export async function releaseFor(tx: DbClient, refType: ReservationRefType, refId: number, reason: string): Promise<number> {
  const res = await tx.stockReservation.updateMany({
    where: { refType, refId, status: "ACTIVE" },
    data: { status: "RELEASED", releasedAt: new Date(), releaseReason: String(reason ?? "").trim().slice(0, 500) || null },
  });
  if (res.count) await syncIfRequirement(tx, refType, refId);
  return res.count;
}

/** Release the ref's ACTIVE reservations of one item only (e.g. a requirement line fully issued). */
export async function releaseItemFor(
  tx: DbClient,
  refType: ReservationRefType,
  refId: number,
  itemId: number,
  reason: string,
): Promise<number> {
  const res = await tx.stockReservation.updateMany({
    where: { refType, refId, itemId, status: "ACTIVE" },
    data: { status: "RELEASED", releasedAt: new Date(), releaseReason: String(reason ?? "").trim().slice(0, 500) || null },
  });
  if (res.count) await syncIfRequirement(tx, refType, refId);
  return res.count;
}

/**
 * Move up to `qty` of an ACTIVE reservation to another ref (same item and warehouse), e.g. a
 * project's held stock handed to the material requirement of its released work order. Total
 * reserved stock does not change, so no ATP check is needed. Returns the quantity moved.
 */
export async function transferReservation(
  tx: DbClient,
  fromId: number,
  qty: number,
  to: { refType: ReservationRefType; refId: number; projectId?: number | null; notes?: string | null },
  reason: string,
  user: SessionUser,
): Promise<number> {
  const src = await tx.stockReservation.findUnique({
    where: { id: fromId },
    select: { id: true, itemId: true, warehouseId: true, qty: true, consumedQty: true, status: true, projectId: true, notes: true, refType: true, refId: true },
  });
  if (!src || src.status !== "ACTIVE") return 0;
  const open = r3(num(src.qty) - num(src.consumedQty));
  const take = r3(Math.min(open, Number(qty)));
  if (!(take > EPS)) return 0;
  const note = String(reason ?? "").trim().slice(0, 200);
  const full = take >= open - EPS;
  const claim = await tx.stockReservation.updateMany({
    where: { id: src.id, status: "ACTIVE" },
    data: full
      ? { status: "RELEASED", releasedAt: new Date(), releaseReason: note || "Handed over" }
      : {
          qty: r3(num(src.qty) - take),
          notes: `${src.notes ? `${src.notes} · ` : ""}${fmtQty(take)} ${note || "handed over"}`.slice(0, 500),
        },
  });
  if (claim.count !== 1) throw new HttpError("A stock reservation changed while it was being handed over — refresh and try again", 409);
  await tx.stockReservation.create({
    data: {
      itemId: src.itemId,
      warehouseId: src.warehouseId,
      qty: take,
      refType: to.refType,
      refId: to.refId,
      projectId: to.projectId ?? src.projectId ?? null,
      notes: to.notes ? String(to.notes).slice(0, 500) : null,
      createdById: Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : null,
    },
  });
  if (src.refType !== to.refType || src.refId !== to.refId) await syncIfRequirement(tx, src.refType, src.refId);
  await syncIfRequirement(tx, to.refType, to.refId);
  return take;
}

/* ───────────────────────── reference labels ───────────────────────── */

export type ReservationRefInfo = { refType: ReservationRefType; refId: number; label: string; href: string | null };

/** Document numbers and links of reservation refs, keyed "REFTYPE:refId". */
export async function describeRefs(
  refs: readonly { refType: ReservationRefType | string; refId: number }[],
  db: DbClient = prisma,
): Promise<Map<string, ReservationRefInfo>> {
  const out = new Map<string, ReservationRefInfo>();
  const ids = (t: string) => [...new Set(refs.filter((r) => r.refType === t).map((r) => r.refId).filter((x) => Number.isSafeInteger(x) && x > 0))];
  const mr = ids("MATERIAL_REQUIREMENT");
  const jc = ids("JOBCARD");
  const so = ids("SALES_ORDER");
  const pr = ids("PROJECT");
  const set = (refType: ReservationRefType, refId: number, label: string, href: string | null) =>
    out.set(refKey(refType, refId), { refType, refId, label, href });
  if (mr.length) {
    for (const r of await db.materialRequirement.findMany({ where: { id: { in: mr } }, select: { id: true, number: true } })) {
      set("MATERIAL_REQUIREMENT", r.id, r.number, `/material-requirements/${r.id}`);
    }
  }
  if (jc.length) {
    for (const r of await db.jobcard.findMany({ where: { id: { in: jc } }, select: { id: true, number: true } })) {
      set("JOBCARD", r.id, r.number, `/jobcards/${r.id}`);
    }
  }
  if (so.length) {
    for (const r of await db.salesOrder.findMany({ where: { id: { in: so } }, select: { id: true, number: true } })) {
      set("SALES_ORDER", r.id, r.number, `/sales-orders/${r.id}`);
    }
  }
  if (pr.length) {
    for (const r of await db.project.findMany({ where: { id: { in: pr } }, select: { id: true, code: true } })) {
      set("PROJECT", r.id, r.code, `/pm/projects/${r.id}`);
    }
  }
  for (const r of refs) {
    const key = refKey(r.refType, r.refId);
    if (out.has(key)) continue;
    const t = r.refType as ReservationRefType;
    if (t === "MANUAL") set(t, r.refId, `Manual hold #${r.refId}`, r.refId > 0 ? `/stock-reservations/${r.refId}` : null);
    else set(t, r.refId, `${RESERVATION_REF_LABELS[t] ?? t} #${r.refId}`, null);
  }
  return out;
}

export function refInfoKey(refType: string, refId: number): string {
  return refKey(refType, refId);
}

/** Who holds the item's ACTIVE reservations (other than the excluded refs), largest first. */
export async function reservationHolders(
  itemId: number,
  db: DbClient = prisma,
  exclude?: ReservationExcludeArg,
  warehouseId?: number | null,
): Promise<(ReservationRefInfo & { qty: number })[]> {
  const rows = await db.stockReservation.findMany({
    where: activeWhere({ itemId }, excludeList(exclude)),
    select: { refType: true, refId: true, warehouseId: true, qty: true, consumedQty: true },
  });
  const byRef = new Map<string, { refType: ReservationRefType; refId: number; qty: number }>();
  for (const r of rows) {
    if (warehouseId && r.warehouseId && r.warehouseId !== warehouseId) continue;
    const open = num(r.qty) - num(r.consumedQty);
    if (open <= EPS) continue;
    const key = refKey(r.refType, r.refId);
    const cur = byRef.get(key) ?? { refType: r.refType, refId: r.refId, qty: 0 };
    cur.qty += open;
    byRef.set(key, cur);
  }
  const list = [...byRef.values()].sort((a, b) => b.qty - a.qty);
  const info = await describeRefs(list, db);
  return list.map((r) => ({ ...(info.get(refKey(r.refType, r.refId)) as ReservationRefInfo), qty: r3(r.qty) }));
}

/* ───────────────────────── the ATP gate ───────────────────────── */

/**
 * Refuse taking `qty` of an item out of `warehouseId` (null = any store) when it would eat into
 * stock reserved for another document: 409 "Only X of ITEM is available to promise in WH
 * (Y reserved for DOC)". A no-op when no ACTIVE reservation of another ref exists for the item.
 *
 * Call it BEFORE posting the outward movement (the figures read the ledger as it stands). When
 * nothing is reserved at that location the shortfall is physical, not a reservation: the gate then
 * stays out of the way and the stock posting reports the shortage in its own words.
 */
export async function assertAvailable(tx: DbClient, input: AssertAvailableInput): Promise<void> {
  const qty = Number(input.qty);
  if (!Number.isFinite(qty) || qty <= EPS) return;
  const exclude = excludeList(input.exclude);
  const foreign = await tx.stockReservation.count({ where: activeWhere({ itemId: input.itemId }, exclude) });
  if (!foreign) return;
  const warehouseId = input.warehouseId ?? null;
  const fig = pick(await itemAtp(input.itemId, tx, exclude), warehouseId);
  if (qty <= fig.atp + EPS) return;
  if (fig.reserved <= EPS) return;

  const label = input.label
    ?? (await tx.item.findUnique({ where: { id: input.itemId }, select: { code: true } }))?.code
    ?? `item #${input.itemId}`;
  const where = await warehouseLabel(warehouseId, tx);
  let holders = await reservationHolders(input.itemId, tx, exclude, warehouseId);
  // Stock can also be short because another store is over-reserved: then name every holder.
  if (!holders.length && warehouseId) holders = await reservationHolders(input.itemId, tx, exclude);
  const docs = holders.slice(0, 3).map((h) => h.label);
  const more = holders.length > 3 ? ` +${holders.length - 3} more` : "";
  const reservedFor = docs.length ? ` reserved for ${docs.join(", ")}${more}` : " reserved";
  throw new HttpError(
    `Only ${fmtQty(Math.max(0, fig.atp))} of ${label} is available to promise in ${where} (${fmtQty(Math.max(0, fig.reserved))}${reservedFor})`,
    409,
  );
}
