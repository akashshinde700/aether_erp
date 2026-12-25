/**
 * Item unit value for costing and stock valuation (round 3, module A9 booksValuation).
 *
 * One shared rate chain, so stock value, the revaluation journal and (from B10) the FG/SFG fallback
 * of journal.ts `itemValuationRate` agree:
 *   1. GRN weighted average — the itemValuationRate query: accepted lines (qtyAccepted > 0,
 *      rate > 0) of ACCEPTED GRNs, rounded to 4 decimals;
 *   2. Item.purchaseRate when > 0;
 *   3. Item.standardCost when > 0;
 *   4. FINISHED / SEMI_FINISHED only: the cost of the item's active APPROVED STANDARD BOM (standard
 *      partition, no project): the cost frozen when it was approved (Bom.standardCostPerUnit), else
 *      the live roll-up (computeBomCosts: line rate → sub-BOM → standard cost → purchase rate per
 *      component). A BOM that is part of a cycle is not used; computeBomCosts guards the recursion;
 *   5. else 0 ("NONE").
 * Steps 1-3 are the round-2 pm `itemRates` order, so the e2e FG (purchaseRate 1150) keeps 1150.
 *
 * `stockValuation(asOf)` values the stock ledger quantity on hand at the end of an IST day with the
 * current unit values, adds the company's material held by third parties (job work, returnable and
 * branch-transfer delivery challans: it left the stock ledger without a journal, so GL 1300 still
 * carries it) and compares the sum with the GL Stock account 1300 (the revaluation preview).
 *
 * This module must not import ./journal (journal.ts imports it in B10).
 */
import type { ItemType } from "@prisma/client";
import { prisma, type DbClient } from "./db";
import { computeBomCosts } from "./bom";
import { jobworkPendingQty } from "./jobworkQuantities";
import { effectiveKind, type WarehouseKindKey } from "./warehouseKindMeta";

export type UnitValueSource = "GRN_AVERAGE" | "PURCHASE_RATE" | "STANDARD_COST" | "BOM_ROLLUP" | "NONE";

export type UnitValue = { rate: number; source: UnitValueSource };

/** The chain order (also the display order of the preview's source summary). */
export const UNIT_VALUE_SOURCES: readonly UnitValueSource[] = ["GRN_AVERAGE", "PURCHASE_RATE", "STANDARD_COST", "BOM_ROLLUP", "NONE"];

export const UNIT_VALUE_SOURCE_LABELS: Readonly<Record<UnitValueSource, string>> = {
  GRN_AVERAGE: "GRN weighted average",
  PURCHASE_RATE: "Item purchase rate",
  STANDARD_COST: "Item standard cost",
  BOM_ROLLUP: "Approved BOM roll-up",
  NONE: "No rate",
};

/** UnitValue plus where a BOM roll-up came from (for the preview). */
export type UnitValueDetail = UnitValue & {
  itemId: number;
  /** BOM whose roll-up gave the rate (BOM_ROLLUP), or the approved BOM that could not be used. */
  bomId: number | null;
  /** BOM_ROLLUP only: FROZEN = the cost frozen at approval (Bom.standardCostPerUnit), LIVE = computeBomCosts now. */
  bomCostBasis: "FROZEN" | "LIVE" | null;
  /** The item's approved STANDARD BOM is part of a cycle, so its roll-up is not used. */
  bomCyclic: boolean;
  /** Components without any rate in the roll-up (they count as 0). */
  missingRates: number;
};

/** Item types whose value may come from their BOM roll-up. */
export const ROLLUP_ITEM_TYPES: readonly ItemType[] = ["FINISHED", "SEMI_FINISHED"];

const IN_CHUNK = 500;
const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r4 = (n: number) => Math.round(n * 10000) / 10000;

const positive = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function chunks<T>(xs: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/**
 * Unit values of many items (one pass; queries run one after another, so it is safe inside a
 * transaction). Unknown ids are left out of the map.
 */
export async function itemUnitValues(itemIds: readonly number[], db: DbClient = prisma): Promise<Map<number, UnitValueDetail>> {
  const ids = [...new Set(itemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const out = new Map<number, UnitValueDetail>();
  if (!ids.length) return out;

  const grnAvg = new Map<number, { q: number; v: number }>();
  const items: { id: number; type: ItemType; purchaseRate: unknown; standardCost: unknown }[] = [];
  for (const part of chunks(ids)) {
    const lines = await db.grnLine.findMany({
      where: { itemId: { in: part }, qtyAccepted: { gt: 0 }, rate: { gt: 0 }, grn: { status: "ACCEPTED" } },
      select: { itemId: true, qtyAccepted: true, rate: true },
    });
    for (const l of lines) {
      const cur = grnAvg.get(l.itemId) ?? { q: 0, v: 0 };
      cur.q += Number(l.qtyAccepted);
      cur.v += Number(l.qtyAccepted) * Number(l.rate ?? 0);
      grnAvg.set(l.itemId, cur);
    }
    items.push(...(await db.item.findMany({
      where: { id: { in: part } },
      select: { id: true, type: true, purchaseRate: true, standardCost: true },
    })));
  }

  const needRollup: number[] = [];
  for (const it of items) {
    const base = { itemId: it.id, bomId: null, bomCostBasis: null, bomCyclic: false, missingRates: 0 };
    const g = grnAvg.get(it.id);
    const purchase = positive(it.purchaseRate);
    const standard = positive(it.standardCost);
    // Same test and rounding as journal.ts itemValuationRate.
    if (g && g.q > 0 && g.v > 0) out.set(it.id, { ...base, rate: r4(g.v / g.q), source: "GRN_AVERAGE" });
    else if (purchase !== null) out.set(it.id, { ...base, rate: purchase, source: "PURCHASE_RATE" });
    else if (standard !== null) out.set(it.id, { ...base, rate: standard, source: "STANDARD_COST" });
    else {
      out.set(it.id, { ...base, rate: 0, source: "NONE" });
      if (ROLLUP_ITEM_TYPES.includes(it.type)) needRollup.push(it.id);
    }
  }
  if (!needRollup.length) return out;

  // The item's active APPROVED BOM of the standard partition (STANDARD kind, no project). When,
  // against the one-active rule, several are active, the oldest wins: the same pick as lib/bom.ts
  // activeBomFor (production, issue slips) and the sub-BOM choice inside computeBomCosts, so an item
  // is valued alike as a top-level item and as a component.
  const bomOf = new Map<number, { id: number; frozen: number | null }>();
  for (const part of chunks(needRollup)) {
    const boms = await db.bom.findMany({
      where: { finishedItemId: { in: part }, isActive: true, status: "APPROVED", kind: "STANDARD", projectId: null },
      select: { id: true, finishedItemId: true, standardCostPerUnit: true },
      orderBy: { id: "asc" },
    });
    for (const b of boms) {
      if (!bomOf.has(b.finishedItemId)) bomOf.set(b.finishedItemId, { id: b.id, frozen: positive(b.standardCostPerUnit) });
    }
  }
  if (!bomOf.size) return out;

  // The cost frozen when the BOM was approved is its standard; legacy BOMs (approved by default,
  // nothing frozen) use the live roll-up.
  let costs: Awaited<ReturnType<typeof computeBomCosts>> | null = null;
  for (const [itemId, bom] of bomOf) {
    const cur = out.get(itemId)!;
    if (bom.frozen !== null) {
      out.set(itemId, { ...cur, rate: r4(bom.frozen), source: "BOM_ROLLUP", bomId: bom.id, bomCostBasis: "FROZEN" });
      continue;
    }
    costs ??= await computeBomCosts(db);
    const cost = costs.get(bom.id);
    if (!cost) continue;
    if (cost.cyclic) {
      out.set(itemId, { ...cur, bomId: bom.id, bomCyclic: true, missingRates: cost.missingRates });
      continue;
    }
    const perUnit = r4(cost.perUnit);
    out.set(itemId, perUnit > 0
      ? { ...cur, rate: perUnit, source: "BOM_ROLLUP", bomId: bom.id, bomCostBasis: "LIVE", missingRates: cost.missingRates }
      : { ...cur, bomId: bom.id, missingRates: cost.missingRates });
  }
  return out;
}

/**
 * Unit value of one item for costing: GRN weighted average → purchase rate → standard cost →
 * (FINISHED / SEMI_FINISHED) approved STANDARD BOM roll-up → 0. An unknown item is { 0, "NONE" }.
 */
export async function itemUnitValue(itemId: number, db: DbClient = prisma): Promise<UnitValue> {
  const v = (await itemUnitValues([itemId], db)).get(itemId);
  return v ? { rate: v.rate, source: v.source } : { rate: 0, source: "NONE" };
}

/* ───────────────────────── stock valuation (revaluation preview) ───────────────────────── */

const IST_OFFSET_MS = 330 * 60_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar day written YYYY-MM-DD. */
export function isIsoDay(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = ISO_DAY.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** A business day as stored on date-only documents: UTC midnight of that IST calendar day. */
export function dayDate(isoDay: string): Date {
  return new Date(`${isoDay}T00:00:00.000Z`);
}

/** First instant after the IST day: rows dated before it (any time of day) belong to the day or earlier. */
export function istDayEndExclusive(isoDay: string): Date {
  return new Date(dayDate(isoDay).getTime() + 86_400_000 - IST_OFFSET_MS);
}

/** First instant of the IST day. */
export function istDayStart(isoDay: string): Date {
  return new Date(dayDate(isoDay).getTime() - IST_OFFSET_MS);
}

export type StockValuationRow = {
  itemId: number;
  code: string;
  name: string;
  type: ItemType;
  uom: string | null;
  qty: number;
  rate: number;
  source: UnitValueSource;
  value: number;
  bomId: number | null;
  bomCostBasis: "FROZEN" | "LIVE" | null;
  bomCyclic: boolean;
  missingRates: number;
};

export type StockValuationWarehouse = {
  warehouseId: number;
  code: string;
  name: string;
  kind: WarehouseKindKey;
  items: number;
  value: number;
};

/** Why company material is with a third party (outside every warehouse of the stock ledger). */
export type StockOutsideKind = "JOBWORK" | "RETURNABLE_CHALLAN" | "BRANCH_TRANSFER";

export const STOCK_OUTSIDE_LABELS: Readonly<Record<StockOutsideKind, string>> = {
  JOBWORK: "At a job worker",
  RETURNABLE_CHALLAN: "Returnable delivery challan",
  BRANCH_TRANSFER: "Branch transfer challan",
};

/** Company material held by a third party on the valuation day, per challan and item. */
export type StockOutsideRow = {
  kind: StockOutsideKind;
  /** Job-work challan or delivery challan id. */
  docId: number;
  number: string;
  partyName: string;
  itemId: number;
  code: string;
  name: string;
  uom: string | null;
  qty: number;
  rate: number;
  source: UnitValueSource;
  value: number;
  /** Detail page of the challan. */
  href: string;
};

export type StockValuation = {
  /** IST day the quantities and the ledger balance are taken at (YYYY-MM-DD). */
  asOf: string;
  rows: StockValuationRow[];
  byWarehouse: StockValuationWarehouse[];
  /** Stock in the warehouses (`rows`) by rate source. */
  bySource: Record<UnitValueSource, { items: number; value: number }>;
  /**
   * Company material with job workers or on returnable / branch-transfer delivery challans: it left
   * the stock ledger without a journal, so GL 1300 still carries it (valued at the same unit values).
   */
  outside: StockOutsideRow[];
  totals: {
    items: number;
    /** Σ qty × unit value of the stock in the warehouses. */
    value: number;
    /** Σ qty × unit value of the material with third parties (`outside`). */
    outside: number;
    /** Balance (Dr − Cr) of GL Stock 1300 from POSTED journals dated on or before asOf. */
    ledger: number;
    /** value + outside − ledger: > 0 means the ledger is short (a revaluation debits 1300). */
    difference: number;
    /** Items (in the warehouses or with third parties) with no rate at all (valued at 0). */
    zeroRateItems: number;
  };
  /** Whether the chart of accounts has the Stock account 1300. */
  stockAccount: { code: string; exists: boolean };
  /** Challans that hold company material on the valuation day (the documents behind `outside`). */
  outsideWarehouses: { jobworkChallans: number; deliveryChallans: number };
};

const STOCK_ACCOUNT = "1300";
const QTY_EPS = 0.0005;

type OutsideQty = Pick<StockOutsideRow, "kind" | "docId" | "number" | "partyName" | "itemId" | "qty" | "href">;

const JOBWORK_OPEN = ["ISSUED", "PARTIAL_RECEIVED"] as const;
const CHALLAN_OPEN: readonly string[] = ["ISSUED", "PARTIALLY_RETURNED"];

/** Σ qtyIn of one refType dated on or after `end`, by "refId:itemId". */
async function inflowAfter(refType: string, end: Date, db: DbClient): Promise<Map<string, number>> {
  const rows = await db.stockLedger.groupBy({
    by: ["refId", "itemId"],
    where: { refType, date: { gte: end }, refId: { not: null } },
    _sum: { qtyIn: true },
  });
  const out = new Map<string, number>();
  for (const r of rows) {
    const q = Number(r._sum.qtyIn ?? 0);
    if (r.refId !== null && q > 0) out.set(`${r.refId}:${r.itemId}`, q);
  }
  return out;
}

const refIdsOf = (m: Map<string, number>) => [...new Set([...m.keys()].map((k) => Number(k.split(":")[0])))];

/**
 * Company material held by third parties at the end of the IST day that ends at `end`, per document
 * and item. It left the stock ledger without a journal, so GL 1300 still carries it:
 *  - job work: sent − good back − used − rejected (jobworkPendingQty), plus the good quantity that came
 *    back (JOBWORK_IN) after the day. Used and rejected quantities were consumed or spoiled at the job
 *    worker: they are not stock any more, so a revaluation writes them off.
 *  - returnable delivery challans: qty − returned while the goods are out, plus returns (DLR) dated
 *    after the day; a challan billed (INVOICED), written off (CLOSED) or cancelled after the day still
 *    had its goods out on that day (those postings are dated when they happen).
 *  - non-returnable branch transfers: the whole quantity (no cost journal is posted for them).
 * Non-returnable supply / sample / other challans post their cost on issue and are not counted.
 * Used and rejected job-work quantities and receipts through a vendor-work-order GRN carry no date of
 * their own: for a past day they are taken as they are now.
 */
async function outsideQuantities(end: Date, db: DbClient): Promise<OutsideQty[]> {
  const out: OutsideQty[] = [];

  // ── job work ──
  const jwLater = await inflowAfter("JOBWORK_IN", end, db);
  const jwSelect = {
    id: true, number: true, party: { select: { name: true } },
    lines: { select: { itemId: true, qtySent: true, qtyReceived: true, qtyUsed: true, qtyRejected: true, qtyReturned: true } },
  } as const;
  const jobwork = await db.jobworkChallan.findMany({
    where: { date: { lt: end }, status: { in: [...JOBWORK_OPEN] } }, select: jwSelect, orderBy: { id: "asc" },
  });
  const seenJw = new Set(jobwork.map((j) => j.id));
  for (const part of chunks(refIdsOf(jwLater).filter((id) => !seenJw.has(id)))) {
    jobwork.push(...(await db.jobworkChallan.findMany({
      where: { id: { in: part }, date: { lt: end }, status: { not: "CANCELLED" } }, select: jwSelect, orderBy: { id: "asc" },
    })));
  }
  for (const jw of jobwork) {
    const pending = new Map<number, number>();
    for (const l of jw.lines) pending.set(l.itemId, (pending.get(l.itemId) ?? 0) + jobworkPendingQty(l));
    for (const [itemId, now] of pending) {
      const qty = r3(now + (jwLater.get(`${jw.id}:${itemId}`) ?? 0));
      if (qty >= QTY_EPS) out.push({ kind: "JOBWORK", docId: jw.id, number: jw.number, partyName: jw.party.name, itemId, qty, href: `/jobwork/${jw.id}` });
    }
  }

  // ── delivery challans ──
  const dcLater = await inflowAfter("DLR", end, db);
  // Billing a returnable challan posts the cost of the goods kept on the billing day, in the same
  // transaction as its INVOICE audit row. The draft invoice's own date can be edited afterwards, so it
  // decides only for a challan without that audit row.
  const billedAudit = { action: "INVOICE", entity: "DeliveryChallan" } as const;
  const billedLater = new Set<number>();
  for (const a of await db.auditLog.findMany({
    where: { ...billedAudit, entityId: { not: null }, createdAt: { gte: end } }, select: { entityId: true },
  })) {
    if (a.entityId !== null) billedLater.add(a.entityId);
  }
  const dcSelect = {
    id: true, number: true, challanType: true, purpose: true, status: true, issuedAt: true, closedAt: true, cancelledAt: true,
    party: { select: { name: true } }, invoice: { select: { date: true } },
    lines: { select: { itemId: true, qty: true, returnedQty: true } },
  } as const;
  const challans = await db.deliveryChallan.findMany({
    where: {
      date: { lt: end },
      OR: [
        { challanType: "RETURNABLE", status: { in: ["ISSUED", "PARTIALLY_RETURNED"] } },
        { challanType: "RETURNABLE", status: "CLOSED", closedAt: { gte: end } },
        { challanType: "RETURNABLE", status: "INVOICED", invoice: { is: { date: { gte: end } } } },
        { challanType: "NON_RETURNABLE", purpose: "BRANCH_TRANSFER", status: { in: ["ISSUED", "CLOSED"] } },
        { status: "CANCELLED", issuedAt: { not: null }, cancelledAt: { gte: end } },
      ],
    },
    select: dcSelect,
    orderBy: { id: "asc" },
  });
  const seenDc = new Set(challans.map((c) => c.id));
  for (const part of chunks([...new Set([...refIdsOf(dcLater), ...billedLater])].filter((id) => !seenDc.has(id)))) {
    challans.push(...(await db.deliveryChallan.findMany({ where: { id: { in: part }, date: { lt: end } }, select: dcSelect, orderBy: { id: "asc" } })));
  }
  // Picked by an invoice dated after the day, but billed (audit row) before the day ended.
  const billedBefore = new Set<number>();
  for (const part of chunks(challans.filter((c) => c.status === "INVOICED" && !billedLater.has(c.id)).map((c) => c.id))) {
    for (const a of await db.auditLog.findMany({
      where: { ...billedAudit, entityId: { in: part }, createdAt: { lt: end } }, select: { entityId: true },
    })) {
      if (a.entityId !== null) billedBefore.add(a.entityId);
    }
  }
  const billedAfterDay = (dc: { id: number; invoice: { date: Date } | null }) =>
    billedLater.has(dc.id) || (!billedBefore.has(dc.id) && !!dc.invoice && dc.invoice.date >= end);
  for (const dc of challans) {
    const kind: StockOutsideKind | null = dc.challanType === "RETURNABLE" ? "RETURNABLE_CHALLAN"
      : dc.purpose === "BRANCH_TRANSFER" ? "BRANCH_TRANSFER" : null;
    if (!kind) continue;
    const base = new Map<number, number>();
    for (const l of dc.lines) {
      if (!l.itemId) continue;
      const qty = Number(l.qty);
      const outstanding = Math.max(0, qty - Number(l.returnedQty));
      let q = 0;
      if (dc.status === "CANCELLED") q = dc.issuedAt && dc.cancelledAt && dc.cancelledAt >= end ? qty : 0;
      else if (kind === "BRANCH_TRANSFER") q = dc.status === "ISSUED" || dc.status === "CLOSED" ? qty : 0;
      else if (CHALLAN_OPEN.includes(dc.status)) q = outstanding;
      else if (dc.status === "CLOSED") q = dc.closedAt && dc.closedAt >= end ? outstanding : 0;
      else if (dc.status === "INVOICED") q = billedAfterDay(dc) ? outstanding : 0;
      base.set(l.itemId, (base.get(l.itemId) ?? 0) + q);
    }
    for (const [itemId, q] of base) {
      const qty = r3(q + (kind === "RETURNABLE_CHALLAN" ? dcLater.get(`${dc.id}:${itemId}`) ?? 0 : 0));
      if (qty >= QTY_EPS) {
        out.push({ kind, docId: dc.id, number: dc.number, partyName: dc.party.name, itemId, qty, href: `/delivery-challans/${dc.id}` });
      }
    }
  }
  return out;
}

/**
 * Stock on hand at the end of the IST day `asOf` (ledger quantity, every warehouse) plus the company
 * material with third parties on that day (`outside`: job work, returnable and branch-transfer
 * delivery challans), valued at the current unit values, against the GL Stock 1300 balance at the
 * same day. Rates are today's (itemUnitValues), not historical ones.
 */
export async function stockValuation(asOf: string, db: DbClient = prisma): Promise<StockValuation> {
  const end = istDayEndExclusive(asOf);
  const balances = await db.stockLedger.groupBy({
    by: ["itemId", "warehouseId"],
    where: { date: { lt: end } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const qtyByItem = new Map<number, number>();
  const qtyByPair: { itemId: number; warehouseId: number; qty: number }[] = [];
  for (const b of balances) {
    const qty = r3(Number(b._sum.qtyIn ?? 0) - Number(b._sum.qtyOut ?? 0));
    if (Math.abs(qty) < QTY_EPS) continue;
    qtyByItem.set(b.itemId, r3((qtyByItem.get(b.itemId) ?? 0) + qty));
    qtyByPair.push({ itemId: b.itemId, warehouseId: b.warehouseId, qty });
  }
  const storeIds = [...qtyByItem.entries()].filter(([, q]) => Math.abs(q) >= QTY_EPS).map(([id]) => id);
  const outsideQty = await outsideQuantities(end, db);
  const itemIds = [...new Set([...storeIds, ...outsideQty.map((o) => o.itemId)])];
  const values = await itemUnitValues(itemIds, db);

  const itemRows: { id: number; code: string; name: string; type: ItemType; uom: { code: string } | null }[] = [];
  for (const part of chunks(itemIds)) {
    itemRows.push(...(await db.item.findMany({
      where: { id: { in: part } },
      select: { id: true, code: true, name: true, type: true, uom: { select: { code: true } } },
    })));
  }
  const itemById = new Map(itemRows.map((it) => [it.id, it]));
  const noValue: UnitValueDetail = { itemId: 0, rate: 0, source: "NONE", bomId: null, bomCostBasis: null, bomCyclic: false, missingRates: 0 };

  const bySource = Object.fromEntries(UNIT_VALUE_SOURCES.map((s) => [s, { items: 0, value: 0 }])) as StockValuation["bySource"];
  const storeItems = itemRows.filter((it) => qtyByItem.has(it.id) && Math.abs(qtyByItem.get(it.id) ?? 0) >= QTY_EPS);
  const rows: StockValuationRow[] = storeItems.map((it) => {
    const qty = qtyByItem.get(it.id) ?? 0;
    const v = values.get(it.id) ?? noValue;
    const value = r2(qty * v.rate);
    bySource[v.source].items += 1;
    bySource[v.source].value = r2(bySource[v.source].value + value);
    return {
      itemId: it.id, code: it.code, name: it.name, type: it.type, uom: it.uom?.code ?? null,
      qty, rate: v.rate, source: v.source, value, bomId: v.bomId, bomCostBasis: v.bomCostBasis, bomCyclic: v.bomCyclic,
      missingRates: v.missingRates,
    };
  });
  rows.sort((a, b) => b.value - a.value || a.code.localeCompare(b.code));

  const warehouseIds = [...new Set(qtyByPair.map((p) => p.warehouseId))];
  const warehouses = warehouseIds.length
    ? await db.warehouse.findMany({ where: { id: { in: warehouseIds } }, select: { id: true, code: true, name: true, kind: true } })
    : [];
  const whMap = new Map(warehouses.map((w) => [w.id, w]));
  const byWh = new Map<number, StockValuationWarehouse>();
  for (const p of qtyByPair) {
    const w = whMap.get(p.warehouseId);
    if (!w) continue;
    const cur = byWh.get(w.id) ?? { warehouseId: w.id, code: w.code, name: w.name, kind: effectiveKind(w), items: 0, value: 0 };
    cur.items += 1;
    cur.value = r2(cur.value + p.qty * (values.get(p.itemId)?.rate ?? 0));
    byWh.set(w.id, cur);
  }
  const byWarehouse = [...byWh.values()].sort((a, b) => b.value - a.value || a.code.localeCompare(b.code));

  const account = await db.account.findUnique({ where: { code: STOCK_ACCOUNT }, select: { id: true } });
  let ledger = 0;
  if (account) {
    const agg = await db.journalLine.aggregate({
      where: { accountId: account.id, journalEntry: { status: "POSTED", date: { lt: end } } },
      _sum: { debit: true, credit: true },
    });
    ledger = r2(Number(agg._sum.debit ?? 0) - Number(agg._sum.credit ?? 0));
  }

  const outside: StockOutsideRow[] = outsideQty.map((o) => {
    const it = itemById.get(o.itemId);
    const v = values.get(o.itemId) ?? noValue;
    return {
      ...o, code: it?.code ?? `#${o.itemId}`, name: it?.name ?? "", uom: it?.uom?.code ?? null,
      rate: v.rate, source: v.source, value: r2(o.qty * v.rate),
    };
  });
  outside.sort((a, b) => b.value - a.value || a.number.localeCompare(b.number) || a.code.localeCompare(b.code));

  const value = r2(rows.reduce((s, r) => s + r.value, 0));
  const outsideValue = r2(outside.reduce((s, r) => s + r.value, 0));
  const zeroRate = new Set([...rows, ...outside].filter((r) => r.source === "NONE").map((r) => r.itemId));
  return {
    asOf,
    rows,
    byWarehouse,
    bySource,
    outside,
    totals: {
      items: rows.length,
      value,
      outside: outsideValue,
      ledger,
      difference: r2(value + outsideValue - ledger),
      zeroRateItems: zeroRate.size,
    },
    stockAccount: { code: STOCK_ACCOUNT, exists: !!account },
    outsideWarehouses: {
      jobworkChallans: new Set(outside.filter((o) => o.kind === "JOBWORK").map((o) => o.docId)).size,
      deliveryChallans: new Set(outside.filter((o) => o.kind !== "JOBWORK").map((o) => o.docId)).size,
    },
  };
}
