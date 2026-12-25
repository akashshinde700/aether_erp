import { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import { ACC } from "@/lib/journal";
import { stockByItem } from "@/lib/stock";
import { effectiveInvoiceStatus, invoiceOutstanding, POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { OPEN_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";
import { loadLedgerAging, type LedgerAgingRow } from "@/lib/aging";
import type { LedgerSide } from "@/lib/partyLedger";
import { dayOffset } from "./period";

/** Decimal / string / null → number (0 for anything non-finite). */
export function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export const r2 = (v: number) => Math.round(v * 100) / 100;
export const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Group rows into { key → sum } and return the top `limit` by value (ties by label). */
export function topBy<T>(
  rows: T[],
  keyOf: (r: T) => string | number | null | undefined,
  labelOf: (r: T) => string,
  valueOf: (r: T) => number,
  limit = 8,
): { key: string; label: string; value: number; count: number }[] {
  const m = new Map<string, { label: string; value: number; count: number }>();
  for (const r of rows) {
    const k = keyOf(r);
    if (k === null || k === undefined || k === "") continue;
    const key = String(k);
    const cur = m.get(key) ?? { label: labelOf(r), value: 0, count: 0 };
    cur.value += valueOf(r);
    cur.count += 1;
    m.set(key, cur);
  }
  return [...m.entries()]
    .map(([key, v]) => ({ key, label: v.label, value: r2(v.value), count: v.count }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
    .slice(0, limit);
}

/* ───────── receivables / payables (document based, same rules as the aging report) ───────── */

/**
 * Party opening balances still open on one ledger side (round 3 · A8): the opening less the money
 * received / paid on account that settles it (lib/aging.ts loadLedgerAging, the aging report's rule).
 * Only parties with an opening balance are loaded.
 */
export async function openOpeningBalances(side: LedgerSide, db: DbClient = prisma, now: Date = new Date()): Promise<LedgerAgingRow[]> {
  const parties = await db.party.findMany({ where: { openingBalance: { gt: 0 } }, select: { id: true } });
  if (!parties.length) return [];
  const aging = await loadLedgerAging(db, side, now, { reconcile: false, partyIds: parties.map((p) => p.id) });
  return aging.rows.filter((r) => r.kind === "OPENING" && r.outstanding > 0.005);
}

const zero = () => new Prisma.Decimal(0);

export type OpenInvoice = {
  id: number; number: string; date: Date; dueDate: Date | null; status: string;
  partyId: number; party: { name: string };
  total: Prisma.Decimal; amountPaid: Prisma.Decimal; amountReturned: Prisma.Decimal; amountCredited: Prisma.Decimal;
  outstanding: number; overdue: boolean;
  /** OPENING = a party's opening balance still to collect (id = −partyId, no due date). */
  kind?: "INVOICE" | "OPENING";
};

/**
 * Posted invoices with a balance still to collect — the receivables-aging rule (posted status,
 * outstanding > 0); `overdue` uses the effective status (open and past its due date). Customer
 * opening balances still open are appended as OPENING rows (no due date, so never overdue).
 */
export async function openInvoices(db: DbClient = prisma, now: Date = new Date()): Promise<OpenInvoice[]> {
  const [invoices, openings] = [await openPostedInvoices(db, now), await openOpeningBalances("CUSTOMER", db, now)];
  return [
    ...invoices,
    ...openings.map((o): OpenInvoice => ({
      id: -o.partyId, number: o.number, date: o.date, dueDate: null, status: "OPENING",
      partyId: o.partyId, party: { name: o.party },
      total: new Prisma.Decimal(o.outstanding), amountPaid: zero(), amountReturned: zero(), amountCredited: zero(),
      outstanding: o.outstanding, overdue: false, kind: "OPENING",
    })),
  ];
}

async function openPostedInvoices(db: DbClient, now: Date): Promise<OpenInvoice[]> {
  const rows = await db.salesInvoice.findMany({
    where: { status: { in: POSTED_INVOICE_STATUSES } },
    select: {
      id: true, number: true, date: true, dueDate: true, status: true, partyId: true,
      total: true, amountPaid: true, amountReturned: true, amountCredited: true,
      party: { select: { name: true } },
    },
    orderBy: { date: "asc" },
  });
  return rows
    .map((inv) => {
      const outstanding = invoiceOutstanding(inv);
      return { ...inv, outstanding, overdue: effectiveInvoiceStatus(inv, now) === "OVERDUE", kind: "INVOICE" as const };
    })
    .filter((inv) => inv.outstanding > 0.005);
}

export type OpenBill = {
  id: number; number: string; date: Date; dueDate: Date | null; status: string;
  partyId: number; party: { name: string };
  outstanding: number; overdue: boolean; dueSoon: boolean;
  /** OPENING = a supplier's opening balance still to pay (id = −partyId, no due date). */
  kind?: "BILL" | "OPENING";
};

/**
 * Posted vendor bills with a balance still to pay; `dueSoon` = due today … +7 days. Supplier opening
 * balances still open are appended as OPENING rows (no due date: never overdue or due soon).
 */
export async function openVendorBills(db: DbClient = prisma, now: Date = new Date()): Promise<OpenBill[]> {
  const [bills, openings] = [await openPostedBills(db, now), await openOpeningBalances("SUPPLIER", db, now)];
  return [
    ...bills,
    ...openings.map((o): OpenBill => ({
      id: -o.partyId, number: o.number, date: o.date, dueDate: null, status: "OPENING",
      partyId: o.partyId, party: { name: o.party },
      outstanding: o.outstanding, overdue: false, dueSoon: false, kind: "OPENING",
    })),
  ];
}

async function openPostedBills(db: DbClient, now: Date): Promise<OpenBill[]> {
  const today = dayOffset(0, now).getTime();
  const week = dayOffset(7, now).getTime();
  const rows = await db.vendorBill.findMany({
    where: { status: { in: OPEN_VENDOR_BILL_STATUSES } },
    select: {
      id: true, number: true, date: true, dueDate: true, status: true, partyId: true,
      total: true, amountPaid: true, amountReturned: true,
      party: { select: { name: true } },
    },
    orderBy: { date: "asc" },
  });
  return rows
    .map((b) => {
      const due = b.dueDate ? new Date(b.dueDate).getTime() : null;
      return {
        id: b.id, number: b.number, date: b.date, dueDate: b.dueDate, status: b.status,
        partyId: b.partyId, party: b.party,
        outstanding: vendorBillOutstanding(b),
        overdue: due !== null && due < today,
        dueSoon: due !== null && due >= today && due <= week,
        kind: "BILL" as const,
      };
    })
    .filter((b) => b.outstanding > 0.005);
}

/** Net invoiced revenue for [start, end): posted invoices (incl. GST) − processed sales returns. */
export async function netSales(range: { start: Date; end: Date }, db: DbClient = prisma): Promise<{ value: number; count: number }> {
  const [inv, ret] = await Promise.all([
    db.salesInvoice.aggregate({
      where: { status: { in: POSTED_INVOICE_STATUSES }, date: { gte: range.start, lt: range.end } },
      _sum: { total: true }, _count: true,
    }),
    db.salesReturn.aggregate({
      where: { status: "PROCESSED", date: { gte: range.start, lt: range.end } },
      _sum: { total: true },
    }),
  ]);
  return { value: r2(num(inv._sum.total) - num(ret._sum.total)), count: inv._count };
}

/* ───────── general ledger ───────── */

export type LedgerAccount = { id: number; code: string; name: string; type: string; balance: number };

/**
 * Debit-minus-credit balance of every postable account over POSTED journals, optionally
 * limited to journals dated in [from, to). Assets/expenses are positive when debit-heavy;
 * liabilities/income/equity come out negative (flip the sign for display).
 */
export async function ledgerBalances(
  range?: { from?: Date; to?: Date },
  db: DbClient = prisma,
): Promise<Map<string, LedgerAccount>> {
  const [accounts, sums] = await Promise.all([
    db.account.findMany({ where: { isGroup: false }, select: { id: true, code: true, name: true, type: true } }),
    db.journalLine.groupBy({
      by: ["accountId"],
      where: {
        journalEntry: {
          status: "POSTED",
          ...(range?.from || range?.to ? { date: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lt: range.to } : {}) } } : {}),
        },
      },
      _sum: { debit: true, credit: true },
    }),
  ]);
  const byId = new Map(sums.map((s) => [s.accountId, num(s._sum.debit) - num(s._sum.credit)]));
  return new Map(accounts.map((a) => [a.code, { ...a, balance: r2(byId.get(a.id) ?? 0) }]));
}

/** Cash and bank accounts: the system Cash (1005) / Bank (1200) codes plus any asset account named cash / bank. */
export function cashAndBank(ledger: Map<string, LedgerAccount>): { cash: LedgerAccount[]; bank: LedgerAccount[] } {
  const assets = [...ledger.values()].filter((a) => a.type === "ASSET");
  const cash = assets.filter((a) => a.code === ACC.Cash || (/\bcash\b/i.test(a.name) && a.code !== ACC.Bank));
  const bank = assets.filter((a) => !cash.includes(a) && (a.code === ACC.Bank || /\bbank\b/i.test(a.name)));
  return { cash, bank };
}

export const sumBalances = (rows: { balance: number }[]) => r2(rows.reduce((s, r) => s + r.balance, 0));

/* ───────── stock valuation ───────── */

export type StockItem = {
  id: number; code: string; name: string; type: string; isActive: boolean;
  category: string; uom: string;
  minStock: number; reorderQty: number | null; maxStock: number | null;
  qty: number; rate: number; value: number;
  /** The item has at least one stock-ledger row (it is, or was, stocked). */
  hasMovement: boolean;
};

/**
 * Quantity on hand per item (all warehouses) valued like the perpetual-inventory postings
 * (lib/journal.ts itemValuationRate): weighted average of accepted GRN line rates,
 * falling back to the item's purchase rate.
 */
export async function stockSnapshot(db: DbClient = prisma): Promise<{
  items: StockItem[];
  byItem: Map<number, StockItem>;
  byWarehouse: { id: number; code: string; name: string; qty: number; value: number; items: number }[];
  totalValue: number;
}> {
  const [items, qtyByItem, perWarehouse, warehouses, grnLines] = await Promise.all([
    db.item.findMany({
      select: {
        id: true, code: true, name: true, type: true, isActive: true, minStock: true, reorderQty: true, maxStock: true,
        purchaseRate: true, category: { select: { name: true } }, uom: { select: { code: true } },
      },
    }),
    stockByItem(db),
    db.stockLedger.groupBy({ by: ["itemId", "warehouseId"], _sum: { qtyIn: true, qtyOut: true } }),
    db.warehouse.findMany({ select: { id: true, code: true, name: true } }),
    db.grnLine.findMany({
      where: { qtyAccepted: { gt: 0 }, rate: { gt: 0 }, grn: { status: "ACCEPTED" } },
      select: { itemId: true, qtyAccepted: true, rate: true },
    }),
  ]);

  const grnAvg = new Map<number, { qty: number; value: number }>();
  for (const l of grnLines) {
    const cur = grnAvg.get(l.itemId) ?? { qty: 0, value: 0 };
    cur.qty += num(l.qtyAccepted);
    cur.value += num(l.qtyAccepted) * num(l.rate);
    grnAvg.set(l.itemId, cur);
  }
  const rateOf = (id: number, purchaseRate: unknown) => {
    const g = grnAvg.get(id);
    if (g && g.qty > 0 && g.value > 0) return Math.round((g.value / g.qty) * 10000) / 10000;
    const p = num(purchaseRate);
    return p > 0 ? p : 0;
  };

  const stockItems: StockItem[] = items.map((i) => {
    const qty = qtyByItem[i.id] ?? 0;
    const rate = rateOf(i.id, i.purchaseRate);
    return {
      id: i.id, code: i.code, name: i.name, type: i.type, isActive: i.isActive,
      category: i.category?.name ?? "Uncategorised", uom: i.uom?.code ?? "",
      minStock: num(i.minStock),
      reorderQty: i.reorderQty === null ? null : num(i.reorderQty),
      maxStock: i.maxStock === null ? null : num(i.maxStock),
      qty, rate, value: r2(Math.max(qty, 0) * rate),
      hasMovement: i.id in qtyByItem,
    };
  });
  const byItem = new Map(stockItems.map((i) => [i.id, i]));

  const wh = new Map<number, { qty: number; value: number; items: Set<number> }>();
  for (const row of perWarehouse) {
    const qty = r3(num(row._sum.qtyIn) - num(row._sum.qtyOut));
    if (Math.abs(qty) < 0.0005) continue;
    const it = byItem.get(row.itemId);
    const cur = wh.get(row.warehouseId) ?? { qty: 0, value: 0, items: new Set<number>() };
    cur.qty += qty;
    cur.value += Math.max(qty, 0) * (it?.rate ?? 0);
    cur.items.add(row.itemId);
    wh.set(row.warehouseId, cur);
  }
  const byWarehouse = warehouses
    .map((w) => {
      const v = wh.get(w.id);
      return { id: w.id, code: w.code, name: w.name, qty: r3(v?.qty ?? 0), value: r2(v?.value ?? 0), items: v?.items.size ?? 0 };
    })
    .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));

  return { items: stockItems, byItem, byWarehouse, totalValue: r2(stockItems.reduce((s, i) => s + i.value, 0)) };
}

/** Same rule as Purchase Suggestions: an active item with a minimum level and stock at or below it. */
export function isLowStock(i: Pick<StockItem, "isActive" | "minStock" | "qty">): boolean {
  return i.isActive && i.minStock > 0 && i.qty <= i.minStock + 0.001;
}

/** An active item with nothing on hand that is, or was, stocked (it has stock movements or a minimum level). */
export function isOutOfStock(i: Pick<StockItem, "isActive" | "minStock" | "qty" | "hasMovement">): boolean {
  return i.isActive && i.qty <= 0.0005 && (i.hasMovement || i.minStock > 0);
}

type AlertItem = Pick<StockItem, "code" | "type" | "isActive" | "minStock" | "qty" | "hasMovement">;

/**
 * The Inventory dashboard's stock alerts, for every page that shows them: stocked (non-service)
 * items that are low (largest shortfall first) or out of stock.
 */
export function stockAlerts<T extends AlertItem>(items: T[]): { low: (T & { deficit: number })[]; outOfStock: T[] } {
  const stocked = items.filter((i) => i.type !== "SERVICE");
  const low = stocked.filter(isLowStock)
    .map((i) => ({ ...i, deficit: Math.max(i.minStock - i.qty, 0) }))
    .sort((a, b) => b.deficit - a.deficit || a.code.localeCompare(b.code));
  return { low, outOfStock: stocked.filter(isOutOfStock) };
}

/** An item row with its stockByItem() quantity, read the way stockSnapshot() reads it (for stockAlerts). */
export function stockLevel<T extends { id: number; code: string; type: string; isActive: boolean; minStock: unknown }>(item: T, stock: Record<number, number>) {
  return { item, code: item.code, type: item.type, isActive: item.isActive, minStock: num(item.minStock), qty: stock[item.id] ?? 0, hasMovement: item.id in stock };
}

/** Suggested order quantity: the item's reorder qty, else up to max stock, else 2 × min − on hand (≥ 1). */
export function suggestedReorder(i: Pick<StockItem, "minStock" | "qty" | "reorderQty" | "maxStock">): number {
  if (i.reorderQty && i.reorderQty > 0) return i.reorderQty;
  if (i.maxStock && i.maxStock > i.qty) return r3(i.maxStock - i.qty);
  return r3(Math.max(i.minStock * 2 - i.qty, 1));
}
