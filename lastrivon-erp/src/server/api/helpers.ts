import type { InvoiceStatus, ItemType, NoteKind } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import { HttpError, isRecord, num, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { ACC, postJournal, type JLine } from "@/lib/journal";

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
) {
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

export async function recalcInvoiceStatus(id: number, db: DbClient = prisma): Promise<void> {
  const inv = await db.salesInvoice.findUnique({ where: { id }, include: { payments: true } });
  if (!inv) return;
  const paid = r2(inv.payments.reduce((s, p) => s + Number(p.amount), 0));
  let status: InvoiceStatus = inv.status;
  if (inv.status !== "DRAFT" && inv.status !== "CANCELLED") {
    if (paid >= Number(inv.total) - 0.01) status = "PAID";
    else if (paid > 0) status = "PARTIALLY_PAID";
    else if (inv.dueDate && new Date(inv.dueDate) < new Date()) status = "OVERDUE";
    else status = "ISSUED";
  }
  await db.salesInvoice.update({ where: { id }, data: { amountPaid: paid, status } });
}

export function noteJournalLines(kind: NoteKind, isSupplier: boolean, amount: number): JLine[] {
  const amt = r2(amount);
  if (kind === "CREDIT") {
    return isSupplier
      ? [{ accountCode: ACC.Creditors, debit: amt }, { accountCode: ACC.JobworkCharges, credit: amt }]
      : [{ accountCode: ACC.Sales, debit: amt }, { accountCode: ACC.Debtors, credit: amt }];
  }
  return isSupplier
    ? [{ accountCode: ACC.JobworkCharges, debit: amt }, { accountCode: ACC.Creditors, credit: amt }]
    : [{ accountCode: ACC.Debtors, debit: amt }, { accountCode: ACC.Sales, credit: amt }];
}

export async function createNoteRecord(
  input: {
    kind: NoteKind;
    partyId: number;
    refType: string;
    refId?: number | null;
    refNo?: string | null;
    qty?: number;
    amount: number;
    reason?: string | null;
  },
  db: DbClient = prisma,
): Promise<string> {
  const party = await db.party.findUnique({ where: { id: input.partyId }, select: { id: true, type: true } });
  if (!party) throw new HttpError("Party not found for note", 404);
  const isSupplier = party.type !== "CUSTOMER";
  const amount = r2(input.amount);
  if (amount <= 0) throw new HttpError("Note amount must be positive", 422);
  const number = await nextNumber(input.kind === "CREDIT" ? "CN" : "DN", db);
  const now = new Date();
  await db.creditDebitNote.create({
    data: {
      number,
      kind: input.kind,
      date: now,
      partyId: input.partyId,
      refType: input.refType,
      refId: input.refId ?? null,
      refNo: input.refNo ?? null,
      qty: r3(input.qty ?? 0),
      amount,
      reason: input.reason ?? null,
      status: "POSTED",
    },
  });
  await postJournal(
    now,
    `${input.kind === "CREDIT" ? "Credit" : "Debit"} note ${number} (${input.refType}${input.refNo ? " " + input.refNo : ""})`,
    noteJournalLines(input.kind, isSupplier, amount),
    db,
  );
  return number;
}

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
