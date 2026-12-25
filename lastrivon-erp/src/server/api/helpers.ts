import type { InvoiceStatus, ItemType, VendorBillStatus } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import { HttpError, isRecord, num, posInt } from "@/lib/api";
import { isPastDue } from "@/lib/invoice";

export const r2 = (x: number) => Math.round(x * 100) / 100;
export const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function requireId(raw: unknown, label = "record"): number {
  const id = posInt(raw);
  if (!id) throw new HttpError(`Invalid ${label} id`, 400);
  return id;
}

export function linesOf(body: Record<string, unknown>, key = "lines"): Record<string, unknown>[] {
  const raw = body[key];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is Record<string, unknown> => {
    if (!isRecord(entry)) return false;
    return Object.values(entry).some((v) => String(v ?? "").trim() !== "");
  });
}

export function stringFields<K extends string>(
  body: Record<string, unknown>,
  fields: readonly K[],
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const f of fields) {
    const v = body[f];
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed !== "") out[f] = trimmed;
    } else if (typeof v === "number" && Number.isFinite(v)) {
      out[f] = String(v);
    }
  }
  return out;
}

export async function requireWarehouse(code: string, db: DbClient = prisma) {
  const wh = await db.warehouse.findFirst({ where: { code, isActive: true } });
  if (!wh) {
    throw new HttpError(`Required warehouse ${code} is not configured — seed warehouses first`, 500);
  }
  return wh;
}

/** Finished goods live in WH-FG; other dispatchable stock lives in WH-MAIN. */
export async function dispatchWarehouseForItemType(
  itemType: ItemType | null | undefined,
  db: DbClient = prisma,
  /** Explicit dispatch-challan header warehouse; overrides the item-type default. */
  headerWarehouseId?: number | null,
) {
  if (headerWarehouseId) {
    const chosen = await db.warehouse.findFirst({ where: { id: headerWarehouseId, isActive: true } });
    if (!chosen) throw new HttpError("The dispatch warehouse is missing or inactive", 409);
    return chosen;
  }
  const preferred = itemType === "FINISHED" ? "WH-FG" : "WH-MAIN";
  const wh = await db.warehouse.findFirst({ where: { code: preferred, isActive: true } });
  if (wh) return wh;
  if (preferred === "WH-FG") {
    return requireWarehouse("WH-MAIN", db);
  }
  throw new HttpError(`Required warehouse ${preferred} is not configured`, 500);
}

/** Load GST rates from the Item master keyed by item id. */
export async function itemGstMap(
  itemIds: (number | null | undefined)[],
  db: DbClient = prisma,
): Promise<Map<number, number>> {
  const ids = [...new Set(itemIds.filter((id): id is number => typeof id === "number" && id > 0))];
  const map = new Map<number, number>();
  if (!ids.length) return map;
  const rows = await db.item.findMany({ where: { id: { in: ids } }, select: { id: true, gstRate: true } });
  for (const r of rows) {
    map.set(r.id, Number(r.gstRate));
  }
  return map;
}

/** Resolve GST rate: explicit line gstRate when supplied, else item master gstRate, else 18 for free-text lines. */
export function resolveGstRate(
  explicit: unknown,
  itemId: number | null | undefined,
  rates: Map<number, number>,
): number {
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    const parsed = Number(explicit);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) return parsed;
  }
  if (itemId && rates.has(itemId)) return rates.get(itemId)!;
  return 18;
}

/** Net POSTED INVOICE-ref credit notes minus debit notes for one invoice. */
export async function invoiceNoteCredit(invoiceId: number, db: DbClient = prisma): Promise<number> {
  const notes = await db.creditDebitNote.findMany({
    where: { refType: "INVOICE", refId: invoiceId, status: "POSTED" },
    select: { kind: true, amount: true },
  });
  return r2(notes.reduce((sum, note) => sum + (note.kind === "DEBIT" ? -1 : 1) * Number(note.amount), 0));
}

export async function recalcInvoiceStatus(id: number, db: DbClient = prisma): Promise<void> {
  const inv = await db.salesInvoice.findUnique({
    where: { id },
    include: { payments: true, salesReturns: { where: { status: "PROCESSED" }, select: { total: true } } },
  });
  if (!inv) return;
  const paid = r2(inv.payments.reduce((s, p) => s + Number(p.amount), 0));
  const returned = r2(inv.salesReturns.reduce((sum, row) => sum + Number(row.total), 0));
  // Credit notes raised against the invoice reduce what the customer owes; debit notes add to it.
  const credited = await invoiceNoteCredit(id, db);
  const netTotal = r2(Math.max(0, Number(inv.total) - returned - credited));
  let status: InvoiceStatus = inv.status;
  if (inv.status !== "DRAFT" && inv.status !== "CANCELLED") {
    if (returned >= Number(inv.total) - 0.01) status = "RETURNED";
    else if (paid >= netTotal - 0.01) status = "PAID";
    else if (returned > 0) status = "PARTIALLY_RETURNED";
    // An unpaid balance past its due date is OVERDUE, whether or not part of
    // it has been paid (matches effectiveInvoiceStatus in lib/invoice.ts).
    // Due today is not overdue: compare against the IST business day.
    else if (isPastDue(inv.dueDate)) status = "OVERDUE";
    else if (paid > 0) status = "PARTIALLY_PAID";
    else status = "ISSUED";
  }
  const claim = await db.salesInvoice.updateMany({
    where: { id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned, status: inv.status },
    data: { amountPaid: paid, amountReturned: returned, amountCredited: credited, status },
  });
  if (claim.count !== 1) throw new HttpError("Invoice changed concurrently while reconciling payments/returns; refresh and retry", 409);
}

export async function recalcVendorBillStatus(id: number, db: DbClient = prisma): Promise<void> {
  const bill = await db.vendorBill.findUnique({
    where: { id },
    // Returns the vendor already netted off this bill (billedNet) are not deducted again.
    include: { purchaseReturns: { where: { status: "PROCESSED", billedNet: false }, select: { total: true } } },
  });
  if (!bill) return;
  const paid = r2(Number(bill.amountPaid));
  const returned = r2(bill.purchaseReturns.reduce((sum, row) => sum + Number(row.total), 0));
  const netTotal = r2(Math.max(0, Number(bill.total) - returned));
  let status: VendorBillStatus = bill.status;
  if (bill.status !== "DRAFT" && bill.status !== "CANCELLED") {
    if (returned >= Number(bill.total) - 0.01) status = "RETURNED";
    else if (paid >= netTotal - 0.01) status = "PAID";
    else if (returned > 0) status = "PARTIALLY_RETURNED";
    else if (paid > 0) status = "PARTIALLY_PAID";
    else status = "POSTED";
  }
  const claim = await db.vendorBill.updateMany({
    where: { id, amountPaid: bill.amountPaid, amountReturned: bill.amountReturned, status: bill.status },
    data: { amountReturned: returned, status },
  });
  if (claim.count !== 1) throw new HttpError("Vendor bill changed concurrently while reconciling payments/returns; refresh and retry", 409);
}

export { createNoteRecord, noteJournalLines } from "./notes";

/** Aggregate per-item ordered/dispatched totals and create or refresh open back orders after dispatch. */
export async function syncBackOrdersForDispatch(
  dc: { id: number; number: string; salesOrderId: number | null },
  db: DbClient = prisma,
): Promise<void> {
  if (!dc.salesOrderId) return;
  const so = await db.salesOrder.findUnique({
    where: { id: dc.salesOrderId },
    include: { lines: { include: { item: true } } },
  });
  if (!so) return;

  const agg = new Map<number, { ordered: number; shipped: number; description: string }>();
  for (const l of so.lines) {
    const prev = agg.get(l.itemId) ?? {
      ordered: 0,
      shipped: 0,
      description: l.item?.name || l.description || `Item ${l.itemId}`,
    };
    prev.ordered = r3(prev.ordered + Number(l.qty));
    prev.shipped = r3(prev.shipped + Number(l.qtyDispatched));
    agg.set(l.itemId, prev);
  }

  for (const [itemId, entry] of agg) {
    const short = r3(entry.ordered - entry.shipped);
    const existing = await db.backOrder.findFirst({
      where: { salesOrderId: so.id, itemId, status: "OPEN" },
    });
    if (short <= 0.001) {
      if (existing) {
        await db.backOrder.update({
          where: { id: existing.id },
          data: { qtyShipped: entry.shipped, qtyShort: 0, status: "FULFILLED", fulfilledAt: new Date() },
        });
      }
      continue;
    }
    if (existing) {
      await db.backOrder.update({
        where: { id: existing.id },
        data: { qtyOrdered: entry.ordered, qtyShipped: entry.shipped, qtyShort: short },
      });
    } else {
      await db.backOrder.create({
        data: {
          salesOrderId: so.id,
          itemId,
          description: entry.description,
          qtyOrdered: entry.ordered,
          qtyShipped: entry.shipped,
          qtyShort: short,
          status: "OPEN",
          dispatchId: dc.id,
          notes: `Auto-created on dispatch ${dc.number}`,
        },
      });
    }
  }
}

/**
 * Distribute a positive delta across duplicate SalesOrder/PurchaseOrder lines
 * sharing the same `itemId`, without applying the full amount to every row.
 */
export function distributeAcrossLines<T extends { id: number; capacity: number }>(
  lines: T[],
  amount: number,
): { id: number; delta: number }[] {
  let remaining = r3(amount);
  const out: { id: number; delta: number }[] = [];
  for (const l of lines) {
    if (remaining <= 0.0005) break;
    const take = r3(Math.min(l.capacity, remaining));
    if (take > 0) {
      out.push({ id: l.id, delta: take });
      remaining = r3(remaining - take);
    }
  }
  return out;
}

export function sumQtyByItem(lines: { itemId: number; qty: number }[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const l of lines) {
    map.set(l.itemId, r3((map.get(l.itemId) ?? 0) + num(l.qty)));
  }
  return map;
}
