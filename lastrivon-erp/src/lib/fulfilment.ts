/**
 * Round 3 · B9a dispatchFulfilment: shared fulfilment arithmetic for sales orders, dispatch
 * challans, delivery challans and invoices.
 *
 * - billedChallanQtyByItem / billedChallanDispatchError (moved here from server/api/documents.ts,
 *   which re-exports them) and billedServiceSpareQtyByItem: goods of an invoice that already
 *   reached the customer by another document, so a dispatch challan cannot ship them twice.
 * - recomputeSalesOrderStatus: the single sales-order completion rule. Called from dispatch,
 *   dispatch cancel and delivery-challan quantity moves (B9a), and from invoice issue / cancel (B9b).
 * - salesOrderFulfilment: per-line ordered / produced / QC-approved / reserved / dispatched /
 *   on drafts / invoiced / pending with a derived line state (GET /sales-orders/:id/fulfilment).
 * - undeliveredInvoiceQty: what is still to be delivered on an invoice (dispatch/new picker).
 *
 * This module imports only from src/lib, so any server module may use it without a cycle.
 */
import type { SalesOrderStatus } from "@prisma/client";
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";

const EPS = 0.001;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const n = (v: unknown) => Number(v ?? 0);

function addTo(map: Map<number, number>, key: number, qty: number): void {
  map.set(key, r3((map.get(key) ?? 0) + qty));
}

/**
 * Goods of an invoice that already reached the customer under a delivery challan billed into it
 * (POST /delivery-challans/:id/invoice sets DeliveryChallan.invoiceId): per item, what the
 * customer kept (qty − returnedQty). A dispatch challan against the same invoice may ship only
 * the rest, or the goods would leave twice.
 *
 * Every non-cancelled billed challan counts, whatever status it moved to after billing (not only
 * INVOICED). Billed challans are non-returnable (supply / sample) or on approval; a returnable
 * challan for any other purpose carries invoiceId only as a reference ("against invoice", e.g.
 * goods back for repair) and is not a delivery of the invoiced goods.
 */
export async function billedChallanQtyByItem(
  invoiceId: number,
  db: DbClient = prisma,
): Promise<{ qty: Map<number, number>; challans: Map<number, string[]> }> {
  const rows = await db.deliveryChallan.findMany({
    where: {
      invoiceId,
      status: { not: "CANCELLED" },
      OR: [{ challanType: "NON_RETURNABLE" }, { purpose: "APPROVAL" }],
    },
    orderBy: { id: "asc" },
    select: { number: true, lines: { select: { itemId: true, qty: true, returnedQty: true } } },
  });
  const qty = new Map<number, number>();
  const challans = new Map<number, string[]>();
  for (const dc of rows) {
    for (const line of dc.lines) {
      if (!line.itemId) continue;
      const kept = Math.max(0, r3(Number(line.qty) - Number(line.returnedQty)));
      if (kept <= 0) continue;
      qty.set(line.itemId, r3((qty.get(line.itemId) ?? 0) + kept));
      const numbers = challans.get(line.itemId) ?? [];
      if (!numbers.includes(dc.number)) numbers.push(dc.number);
      challans.set(line.itemId, numbers);
    }
  }
  return { qty, challans };
}

/**
 * The refusal for a dispatch that would ship goods a billed delivery challan already delivered,
 * or null when no billed challan delivered this item (the caller keeps its own message).
 * `shippedQty` is everything already out against the invoice: the billed challans' qty plus
 * earlier (non-cancelled) dispatch challans, which the message names so the remainder adds up.
 */
export async function billedChallanDispatchError(
  invoiceNumber: string,
  itemId: number,
  requested: number,
  invoicedQty: number,
  shippedQty: number,
  billed: { qty: Map<number, number>; challans: Map<number, string[]> },
  db: DbClient = prisma,
): Promise<HttpError | null> {
  const viaChallan = billed.qty.get(itemId) ?? 0;
  if (viaChallan <= 0) return null;
  const item = await db.item.findUnique({ where: { id: itemId }, select: { code: true } });
  const label = item?.code ?? `#${itemId}`;
  const numbers = billed.challans.get(itemId) ?? [];
  const left = Math.max(0, r3(invoicedQty - shippedQty));
  const viaDispatch = Math.max(0, r3(shippedQty - viaChallan));
  return new HttpError(
    `Invoice ${invoiceNumber} was billed from delivery challan${numbers.length > 1 ? "s" : ""} ${numbers.join(", ")}, which already delivered ${viaChallan} of ${label}` +
      (viaDispatch > 0 ? ` (dispatch challans shipped another ${viaDispatch})` : "") +
      (left > 0
        ? `; only ${left} of the ${invoicedQty} invoiced is left to dispatch (requested ${requested})`
        : ` — nothing is left to dispatch for this item; do not ship these goods again`),
    409,
  );
}

/**
 * Chargeable service spares already issued from stock (SVC stock-out) on service calls billed into
 * this invoice, per item. They left the store with the engineer, so a dispatch challan against the
 * same invoice must not ship (and cost) them again.
 */
export async function billedServiceSpareQtyByItem(invoiceId: number, db: DbClient = prisma): Promise<Map<number, number>> {
  const rows = await db.serviceSparePart.findMany({
    where: { isChargeable: true, issuedAt: { not: null }, serviceCall: { invoiceId } },
    select: { itemId: true, qty: true },
  });
  const out = new Map<number, number>();
  for (const row of rows) addTo(out, row.itemId, n(row.qty));
  return out;
}

/* ═════════════════════════ invoices: what is left to deliver ═════════════════════════ */

/**
 * Per invoice and item, the quantity still to be delivered: invoiced goods (service items never
 * ship) − every non-cancelled dispatch challan against the invoice (drafts included, as the create
 * cap counts them) − goods kept from billed delivery challans − issued chargeable service spares.
 * Never negative. Queries run one after another (safe inside a transaction).
 */
export async function undeliveredInvoiceQty(
  invoiceIds: readonly number[],
  db: DbClient = prisma,
): Promise<Map<number, Map<number, number>>> {
  const ids = [...new Set(invoiceIds)].filter((id) => Number.isInteger(id) && id > 0);
  const out = new Map<number, Map<number, number>>();
  if (!ids.length) return out;
  const lines = await db.salesInvoiceLine.findMany({
    where: { invoiceId: { in: ids }, item: { type: { not: "SERVICE" } } },
    select: { invoiceId: true, itemId: true, qty: true },
  });
  const dispatched = await db.dispatchLine.findMany({
    where: { challan: { invoiceId: { in: ids }, status: { not: "CANCELLED" } } },
    select: { itemId: true, qty: true, challan: { select: { invoiceId: true } } },
  });
  const billedDlc = await db.deliveryChallanLine.findMany({
    where: {
      challan: { invoiceId: { in: ids }, status: { not: "CANCELLED" }, OR: [{ challanType: "NON_RETURNABLE" }, { purpose: "APPROVAL" }] },
    },
    select: { itemId: true, qty: true, returnedQty: true, challan: { select: { invoiceId: true } } },
  });
  const spares = await db.serviceSparePart.findMany({
    where: { isChargeable: true, issuedAt: { not: null }, serviceCall: { invoiceId: { in: ids } } },
    select: { itemId: true, qty: true, serviceCall: { select: { invoiceId: true } } },
  });
  const bucket = (invoiceId: number) => {
    let m = out.get(invoiceId);
    if (!m) out.set(invoiceId, (m = new Map()));
    return m;
  };
  for (const l of lines) addTo(bucket(l.invoiceId), l.itemId, n(l.qty));
  const take = (invoiceId: number | null | undefined, itemId: number | null | undefined, qty: number) => {
    if (!invoiceId || !itemId || qty <= 0) return;
    const m = out.get(invoiceId);
    if (m?.has(itemId)) m.set(itemId, r3((m.get(itemId) ?? 0) - qty));
  };
  for (const l of dispatched) take(l.challan.invoiceId, l.itemId, n(l.qty));
  for (const l of billedDlc) take(l.challan.invoiceId, l.itemId, Math.max(0, r3(n(l.qty) - n(l.returnedQty))));
  for (const s of spares) take(s.serviceCall.invoiceId, s.itemId, n(s.qty));
  for (const m of out.values()) for (const [itemId, qty] of m) m.set(itemId, Math.max(0, r3(qty)));
  return out;
}

/**
 * What can still be dispatched against each invoice (the dispatch/new picker and prefill):
 * undeliveredInvoiceQty, and for an invoice raised from a sales order no more than the order's
 * goods lines have left to ship (dispatch refuses past that, and an order that is not CONFIRMED /
 * PROCESSING or is closed ships nothing). Items with nothing left are dropped.
 */
export async function dispatchableInvoiceQty(
  invoiceIds: readonly number[],
  db: DbClient = prisma,
): Promise<Map<number, Map<number, number>>> {
  const left = await undeliveredInvoiceQty(invoiceIds, db);
  const out = new Map<number, Map<number, number>>();
  if (!left.size) return out;
  const invoices = await db.salesInvoice.findMany({ where: { id: { in: [...left.keys()] } }, select: { id: true, salesOrderId: true } });
  const soIds = [...new Set(invoices.map((i) => i.salesOrderId).filter((id): id is number => typeof id === "number"))];
  const orders = soIds.length
    ? await db.salesOrder.findMany({
        where: { id: { in: soIds } },
        select: { id: true, status: true, closedAt: true, lines: { select: { itemId: true, qty: true, qtyDispatched: true, item: { select: { type: true } } } } },
      })
    : [];
  const soLeft = new Map<number, Map<number, number>>();
  for (const so of orders) {
    const m = new Map<number, number>();
    if ((so.status === "CONFIRMED" || so.status === "PROCESSING") && !so.closedAt) {
      for (const l of so.lines) if (l.item.type !== "SERVICE") addTo(m, l.itemId, Math.max(0, r3(n(l.qty) - n(l.qtyDispatched))));
    }
    soLeft.set(so.id, m);
  }
  for (const inv of invoices) {
    const items = left.get(inv.id);
    if (!items) continue;
    const cap = inv.salesOrderId ? soLeft.get(inv.salesOrderId) ?? new Map<number, number>() : null;
    const m = new Map<number, number>();
    for (const [itemId, qty] of items) {
      const q = cap ? Math.min(qty, cap.get(itemId) ?? 0) : qty;
      if (q > EPS) m.set(itemId, r3(q));
    }
    if (m.size) out.set(inv.id, m);
  }
  return out;
}

/** Invoice ids (of those given) that still have something to deliver. */
export async function invoicesWithUndeliveredQty(invoiceIds: readonly number[], db: DbClient = prisma): Promise<Set<number>> {
  const left = await undeliveredInvoiceQty(invoiceIds, db);
  const open = new Set<number>();
  for (const [invoiceId, items] of left) if ([...items.values()].some((q) => q > EPS)) open.add(invoiceId);
  return open;
}

/* ═════════════════════════ sales orders: invoiced against deliveries ═════════════════════════ */

/**
 * Per item, the quantity of a sales order that is invoiced AND matched to a delivery (`matched`,
 * the "fully invoiced" half of the completion rule), and what its invoices bill (`billed`, shown
 * on the fulfilment view):
 * - issued invoices of the order (salesOrderId), and invoices billed from the order's delivery
 *   challans:
 *   - with no delivery link (no challan against it, no dispatchId, no dispatch-line lines, no billed
 *     delivery challan or service spare) the invoice counts in full (bill-then-ship-on-the-order or
 *     ship-then-bill flows);
 *   - an invoice that tracks its own deliveries counts only what was delivered against it:
 *     min(invoiced, dispatched / delivered challans against it + billed delivery challans kept +
 *     issued service spares + lines billing a dispatch line). So an order invoiced in full but
 *     shipped partly against the invoice and partly SO-only stays DISPATCHED (round-2 pin,
 *     tests/inventory-valuation "6 SO-only + 4 invoice-linked");
 * - an invoice without the order link that the order's own dispatched challans shipped against
 *   (DispatchChallan.invoiceId) or were billed into (SalesInvoice.dispatchId, line dispatchLineId)
 *   counts up to what those challans carried, so an invoice shared with another order is never
 *   counted twice.
 * Queries run one after another: this is called inside interactive transactions.
 */
async function salesOrderInvoicing(soId: number, db: DbClient): Promise<{ billed: Map<number, number>; matched: Map<number, number> }> {
  const billed = new Map<number, number>();
  const matched = new Map<number, number>();
  const viaDlc = await db.deliveryChallan.findMany({
    where: { salesOrderId: soId, status: { not: "CANCELLED" }, invoiceId: { not: null } },
    select: { invoiceId: true },
  });
  const dlcInvoiceIds = new Set(viaDlc.map((d) => d.invoiceId).filter((id): id is number => typeof id === "number"));
  const soChallans = await db.dispatchChallan.findMany({
    where: { salesOrderId: soId, status: { in: ["DISPATCHED", "DELIVERED"] } },
    select: { id: true, invoiceId: true, lines: { select: { id: true, itemId: true, qty: true } } },
  });
  const soChallanIds = soChallans.map((c) => c.id);
  const soLineIds = soChallans.flatMap((c) => c.lines.map((l) => l.id));
  const shippedAgainst = [...new Set(soChallans.map((c) => c.invoiceId).filter((id): id is number => typeof id === "number"))];
  const invoices = await db.salesInvoice.findMany({
    where: {
      status: { notIn: ["DRAFT", "CANCELLED"] },
      OR: [
        { salesOrderId: soId },
        ...(dlcInvoiceIds.size ? [{ id: { in: [...dlcInvoiceIds] } }] : []),
        ...(shippedAgainst.length ? [{ id: { in: shippedAgainst } }] : []),
        ...(soChallanIds.length ? [{ dispatchId: { in: soChallanIds } }, { lines: { some: { dispatchLineId: { in: soLineIds } } } }] : []),
      ],
    },
    select: { id: true, salesOrderId: true, dispatchId: true, lines: { select: { itemId: true, qty: true, dispatchLineId: true } } },
  });
  if (!invoices.length) return { billed, matched };
  const ofOrder = invoices.filter((inv) => inv.salesOrderId === soId || dlcInvoiceIds.has(inv.id));
  const ids = ofOrder.map((i) => i.id);
  const dispatchIds = ofOrder.map((i) => i.dispatchId).filter((id): id is number => typeof id === "number");
  const challans = ids.length
    ? await db.dispatchChallan.findMany({
        where: { status: { not: "CANCELLED" }, OR: [{ invoiceId: { in: ids } }, ...(dispatchIds.length ? [{ id: { in: dispatchIds } }] : [])] },
        select: { id: true, invoiceId: true, status: true, lines: { select: { itemId: true, qty: true } } },
      })
    : [];
  const delivered = ids.length ? await undeliveredBasis(ids, db) : new Map<number, Map<number, number>>();
  for (const inv of invoices) {
    const invoiced = new Map<number, number>();
    for (const l of inv.lines) addTo(invoiced, l.itemId, n(l.qty));
    if (!ofOrder.includes(inv)) {
      if (inv.salesOrderId !== null) continue; // another order's invoice: that order counts it
      const billedLines = new Set(inv.lines.map((l) => l.dispatchLineId).filter((id): id is number => typeof id === "number"));
      const carried = new Map<number, number>();
      for (const c of soChallans) {
        if (c.invoiceId !== inv.id && c.id !== inv.dispatchId && !c.lines.some((l) => billedLines.has(l.id))) continue;
        for (const l of c.lines) addTo(carried, l.itemId, n(l.qty));
      }
      for (const [itemId, qty] of invoiced) {
        const take = Math.min(qty, carried.get(itemId) ?? 0);
        addTo(billed, itemId, take);
        addTo(matched, itemId, take);
      }
      continue;
    }
    for (const [itemId, qty] of invoiced) addTo(billed, itemId, qty);
    const own = challans.filter((c) => c.invoiceId === inv.id || c.id === inv.dispatchId);
    const basis = delivered.get(inv.id);
    const tracked = own.length > 0 || inv.dispatchId !== null || inv.lines.some((l) => l.dispatchLineId !== null) || Boolean(basis?.size);
    if (!tracked) {
      for (const [itemId, qty] of invoiced) addTo(matched, itemId, qty);
      continue;
    }
    const shipped = new Map<number, number>();
    for (const c of own) {
      if (c.status !== "DISPATCHED" && c.status !== "DELIVERED") continue;
      for (const l of c.lines) addTo(shipped, l.itemId, n(l.qty));
    }
    for (const [itemId, qty] of basis ?? []) addTo(shipped, itemId, qty);
    for (const l of inv.lines) if (l.dispatchLineId !== null) addTo(shipped, l.itemId, n(l.qty));
    for (const [itemId, qty] of invoiced) addTo(matched, itemId, Math.min(qty, shipped.get(itemId) ?? 0));
  }
  return { billed, matched };
}

/** Per item, the order's quantity invoiced and matched to a delivery (see salesOrderInvoicing). */
export async function salesOrderInvoicedByItem(soId: number, db: DbClient = prisma): Promise<Map<number, number>> {
  return (await salesOrderInvoicing(soId, db)).matched;
}

/** Billed delivery-challan goods kept + issued service spares, per invoice and item (sequential queries). */
async function undeliveredBasis(invoiceIds: number[], db: DbClient): Promise<Map<number, Map<number, number>>> {
  const out = new Map<number, Map<number, number>>();
  const put = (invoiceId: number | null, itemId: number | null, qty: number) => {
    if (!invoiceId || !itemId || qty <= 0) return;
    let m = out.get(invoiceId);
    if (!m) out.set(invoiceId, (m = new Map()));
    addTo(m, itemId, qty);
  };
  const dlc = await db.deliveryChallanLine.findMany({
    where: { challan: { invoiceId: { in: invoiceIds }, status: { not: "CANCELLED" }, OR: [{ challanType: "NON_RETURNABLE" }, { purpose: "APPROVAL" }] } },
    select: { itemId: true, qty: true, returnedQty: true, challan: { select: { invoiceId: true } } },
  });
  const spares = await db.serviceSparePart.findMany({
    where: { isChargeable: true, issuedAt: { not: null }, serviceCall: { invoiceId: { in: invoiceIds } } },
    select: { itemId: true, qty: true, serviceCall: { select: { invoiceId: true } } },
  });
  for (const l of dlc) put(l.challan.invoiceId, l.itemId, Math.max(0, r3(n(l.qty) - n(l.returnedQty))));
  for (const s of spares) put(s.serviceCall.invoiceId, s.itemId, n(s.qty));
  return out;
}

/* ═════════════════════════ the sales-order completion rule ═════════════════════════ */

/**
 * The one sales-order status rule (B9a). Never touches a DRAFT, CANCELLED or closed (closedAt) order.
 * - every line fully dispatched and every item fully invoiced against deliveries (salesOrderInvoicedByItem) → COMPLETED
 * - every line fully dispatched → DISPATCHED
 * - otherwise an order that was DISPATCHED / COMPLETED goes back to PROCESSING
 *   (CONFIRMED / PROCESSING orders keep their status until they are fully dispatched).
 * Status claim by updateMany on the status read; returns the status after the call (null: no order).
 */
export async function recomputeSalesOrderStatus(tx: DbClient, soId: number): Promise<SalesOrderStatus | null> {
  const so = await tx.salesOrder.findUnique({
    where: { id: soId },
    select: { id: true, number: true, status: true, closedAt: true, lines: { select: { itemId: true, qty: true, qtyDispatched: true } } },
  });
  if (!so) return null;
  if (so.status === "DRAFT" || so.status === "CANCELLED" || so.closedAt || !so.lines.length) return so.status;
  const fullyDispatched = so.lines.every((l) => n(l.qtyDispatched) >= n(l.qty) - EPS);
  let next: SalesOrderStatus = so.status;
  if (fullyDispatched) {
    const ordered = new Map<number, number>();
    for (const l of so.lines) addTo(ordered, l.itemId, n(l.qty));
    const invoiced = await salesOrderInvoicedByItem(so.id, tx);
    const fullyInvoiced = [...ordered].every(([itemId, qty]) => (invoiced.get(itemId) ?? 0) >= qty - EPS);
    next = fullyInvoiced ? "COMPLETED" : "DISPATCHED";
  } else if (so.status === "DISPATCHED" || so.status === "COMPLETED") {
    next = "PROCESSING";
  }
  if (next === so.status) return so.status;
  const claim = await tx.salesOrder.updateMany({ where: { id: so.id, status: so.status, closedAt: null }, data: { status: next } });
  if (claim.count !== 1) throw new HttpError(`Sales order ${so.number} changed while it was being updated; refresh and try again`, 409);
  return next;
}

/* ═════════════════════════ per-line fulfilment ═════════════════════════ */

export const SO_LINE_FULFILMENT_STATES = ["PENDING", "PARTIALLY_DISPATCHED", "DISPATCHED", "INVOICED", "COMPLETED"] as const;
export type SoLineFulfilmentState = (typeof SO_LINE_FULFILMENT_STATES)[number];

export type SoLineFulfilment = {
  lineId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string;
  ordered: number;
  /** Produced on work orders (jobcards) raised for this line. */
  produced: number;
  /** Accepted at final QC on those work orders. */
  qcApproved: number;
  /** Open SALES_ORDER reservations of the order for the item, spread over its lines. */
  reserved: number;
  dispatched: number;
  /** On DRAFT dispatch challans of the order (not yet shipped). */
  onDrafts: number;
  /** Billed on issued invoices of the order (and, for an invoice without the order link, what this order's challans carried into it). */
  invoiced: number;
  /** Invoiced and matched to a delivery (salesOrderInvoicedByItem: the rule recomputeSalesOrderStatus uses). */
  invoicedDelivered: number;
  /** Still to ship: ordered − dispatched. */
  pending: number;
  state: SoLineFulfilmentState;
};

export type SalesOrderFulfilment = {
  salesOrderId: number;
  number: string;
  status: SalesOrderStatus;
  closedAt: Date | null;
  lines: SoLineFulfilment[];
  totals: { ordered: number; dispatched: number; onDrafts: number; invoiced: number; pending: number };
};

/** Spread per-item totals over the order's lines of that item (line order, capped, rest to the last line). */
function spread(lines: { id: number; itemId: number; cap: number }[], totals: Map<number, number>): Map<number, number> {
  const out = new Map<number, number>();
  const byItem = new Map<number, { id: number; cap: number }[]>();
  for (const l of lines) byItem.set(l.itemId, [...(byItem.get(l.itemId) ?? []), { id: l.id, cap: l.cap }]);
  for (const [itemId, group] of byItem) {
    let left = r3(totals.get(itemId) ?? 0);
    group.forEach((l, i) => {
      const take = i === group.length - 1 ? Math.max(0, left) : Math.max(0, Math.min(left, l.cap));
      out.set(l.id, r3(take));
      left = r3(left - take);
    });
  }
  return out;
}

export function soLineState(f: { ordered: number; dispatched: number; invoiced: number; invoicedDelivered: number }): SoLineFulfilmentState {
  const full = (q: number) => q >= f.ordered - EPS;
  if (f.ordered <= EPS) return "COMPLETED";
  if (full(f.dispatched) && full(f.invoicedDelivered)) return "COMPLETED";
  if (full(f.dispatched)) return "DISPATCHED";
  if (full(f.invoiced)) return "INVOICED";
  if (f.dispatched > EPS) return "PARTIALLY_DISPATCHED";
  return "PENDING";
}

/** Per-line fulfilment of a sales order (null when it does not exist). */
export async function salesOrderFulfilment(soId: number, db: DbClient = prisma): Promise<SalesOrderFulfilment | null> {
  const so = await db.salesOrder.findUnique({
    where: { id: soId },
    select: {
      id: true, number: true, status: true, closedAt: true,
      lines: {
        orderBy: { id: "asc" },
        select: { id: true, itemId: true, qty: true, qtyDispatched: true, item: { select: { code: true, name: true, uom: { select: { code: true } } } } },
      },
    },
  });
  if (!so) return null;
  const lineIds = so.lines.map((l) => l.id);
  const jobcards = await db.jobcard.findMany({ where: { salesOrderLineId: { in: lineIds } }, select: { id: true, status: true, salesOrderLineId: true, qtyProduced: true } });
  const reservations = await db.stockReservation.findMany({ where: { refType: "SALES_ORDER", refId: so.id, status: "ACTIVE" }, select: { itemId: true, qty: true, consumedQty: true } });
  const drafts = await db.dispatchLine.findMany({
    where: { challan: { salesOrderId: so.id, status: "DRAFT" } },
    select: { itemId: true, qty: true, salesOrderLineId: true },
  });
  const { billed, matched } = await salesOrderInvoicing(so.id, db);
  const liveJobcards = jobcards.filter((j) => String(j.status) !== "CANCELLED");
  const liveJobcardIds = liveJobcards.map((j) => j.id);
  // Final-inspection results of those work orders: a FINAL gate QC names the production batch
  // (B8b) and may also name the jobcard, so match both ways (once per QC).
  const batches = liveJobcardIds.length
    ? await db.productionBatch.findMany({ where: { jobcardId: { in: liveJobcardIds } }, select: { id: true, jobcardId: true } })
    : [];
  const jobcardOfBatch = new Map(batches.map((b) => [b.id, b.jobcardId]));
  const qcs = liveJobcardIds.length
    ? await db.qualityCheck.findMany({
        where: {
          stage: "FINAL",
          result: { not: "PENDING" },
          OR: [{ jobcardId: { in: liveJobcardIds } }, ...(batches.length ? [{ productionBatchId: { in: batches.map((b) => b.id) } }] : [])],
        },
        select: { id: true, jobcardId: true, productionBatchId: true, result: true, acceptedQty: true, inspectedQty: true },
      })
    : [];
  const produced = new Map<number, number>();
  const qcApproved = new Map<number, number>();
  const lineOfJobcard = new Map<number, number>();
  for (const j of liveJobcards) {
    if (!j.salesOrderLineId) continue;
    lineOfJobcard.set(j.id, j.salesOrderLineId);
    addTo(produced, j.salesOrderLineId, n(j.qtyProduced));
  }
  for (const q of qcs) {
    const jobcardId = q.jobcardId ?? (q.productionBatchId ? jobcardOfBatch.get(q.productionBatchId) ?? null : null);
    const lineId = jobcardId ? lineOfJobcard.get(jobcardId) : undefined;
    if (!lineId) continue;
    const accepted = q.acceptedQty !== null ? n(q.acceptedQty) : q.result === "PASS" ? n(q.inspectedQty) : 0;
    addTo(qcApproved, lineId, accepted);
  }
  const reservedByItem = new Map<number, number>();
  for (const r of reservations) addTo(reservedByItem, r.itemId, Math.max(0, r3(n(r.qty) - n(r.consumedQty))));
  const draftByLine = new Map<number, number>();
  const draftLooseByItem = new Map<number, number>();
  for (const d of drafts) {
    if (d.salesOrderLineId && lineIds.includes(d.salesOrderLineId)) addTo(draftByLine, d.salesOrderLineId, n(d.qty));
    else addTo(draftLooseByItem, d.itemId, n(d.qty));
  }
  const open = so.lines.map((l) => ({ id: l.id, itemId: l.itemId, cap: Math.max(0, r3(n(l.qty) - n(l.qtyDispatched))) }));
  const full = so.lines.map((l) => ({ id: l.id, itemId: l.itemId, cap: n(l.qty) }));
  const reservedSpread = spread(open, reservedByItem);
  const looseSpread = spread(open, draftLooseByItem);
  const billedSpread = spread(full, billed);
  const matchedSpread = spread(full, matched);

  const lines: SoLineFulfilment[] = so.lines.map((l) => {
    const ordered = r3(n(l.qty));
    const dispatched = r3(n(l.qtyDispatched));
    const invoiced = billedSpread.get(l.id) ?? 0;
    const invoicedDelivered = matchedSpread.get(l.id) ?? 0;
    return {
      lineId: l.id,
      itemId: l.itemId,
      itemCode: l.item.code,
      itemName: l.item.name,
      uom: l.item.uom?.code ?? "",
      ordered,
      produced: produced.get(l.id) ?? 0,
      qcApproved: qcApproved.get(l.id) ?? 0,
      reserved: reservedSpread.get(l.id) ?? 0,
      dispatched,
      onDrafts: r3((draftByLine.get(l.id) ?? 0) + (looseSpread.get(l.id) ?? 0)),
      invoiced,
      invoicedDelivered,
      pending: Math.max(0, r3(ordered - dispatched)),
      state: soLineState({ ordered, dispatched, invoiced, invoicedDelivered }),
    };
  });
  const sum = (k: "ordered" | "dispatched" | "onDrafts" | "invoiced" | "pending") => r3(lines.reduce((s, l) => s + l[k], 0));
  return {
    salesOrderId: so.id,
    number: so.number,
    status: so.status,
    closedAt: so.closedAt,
    lines,
    totals: { ordered: sum("ordered"), dispatched: sum("dispatched"), onDrafts: sum("onDrafts"), invoiced: sum("invoiced"), pending: sum("pending") },
  };
}
