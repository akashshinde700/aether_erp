import type { SessionUser } from "@/lib/auth";
import { prisma, type DbClient } from "@/lib/db";
import { HttpError, audit, dateOf, ok, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { computeTaxTotals } from "@/lib/tax";
import { postMovement } from "@/lib/stock";
import { ACC, autoJournalPurchaseReturn, autoJournalSalesReturn, autoJournalStockValue } from "@/lib/journal";
import { RETURNABLE_INVOICE_STATUSES } from "@/lib/invoice";
import { POSTED_VENDOR_BILL_STATUSES } from "@/lib/vendorBill";
import { linesOf, r2, r3, recalcInvoiceStatus, recalcVendorBillStatus, requireWarehouse } from "./helpers";
import { createNoteRecord } from "./notes";
import { remainingQuantities } from "@/lib/returnSource";
import { dcUnitCosts } from "./deliveryChallans";

type RequestLine = {
  sourceLineId: number | null;
  itemId: number | null;
  dispatchLineId: number | null;
  qty: number;
};
type InvoiceSourceLine = { id: number; itemId: number; qty: unknown; rate: unknown; gstRate: unknown; amount?: unknown; dispatchLineId?: number | null };

/**
 * Round 6: the value of one returned unit is the invoice line's amount per unit, which is net of the
 * line discount (the header discount is apportioned separately below). Lines without an amount
 * snapshot fall back to the rate.
 */
function returnUnitRate(line: InvoiceSourceLine): number {
  const qty = Number(line.qty);
  const amount = Number(line.amount);
  if (qty > 0 && Number.isFinite(amount) && amount >= 0) return Math.round((amount / qty) * 10000) / 10000;
  return Number(line.rate);
}

/** Value of `qty` returned units, pro rata to the line amount (so a full return equals the line exactly). */
function returnAmount(line: InvoiceSourceLine, qty: number): number {
  const lineQty = Number(line.qty);
  const amount = Number(line.amount);
  if (lineQty > 0 && Number.isFinite(amount) && amount >= 0) return r2((amount * qty) / lineQty);
  return r2(qty * Number(line.rate));
}
type DispatchSourceLine = { id: number; challanId: number; itemId: number; qty: unknown; warehouseId: number | null };
type GrnSourceLine = {
  id: number;
  grnId: number;
  itemId: number;
  qtyAccepted: unknown;
  rate: unknown;
  warehouseId: number | null;
  gstRate: unknown;
  intraState: boolean | null;
};

function parseRequests(body: Record<string, unknown>, sourceKey: "invoiceLineId" | "grnLineId"): RequestLine[] {
  const raw = linesOf(body);
  if (!raw.length) throw new HttpError("Add at least one return line", 422);
  return raw.map((line, index) => {
    const qty = r3(Number(line.qty));
    if (!Number.isFinite(qty) || qty <= 0) throw new HttpError(`Return line ${index + 1} needs a finite positive quantity`, 422);
    const sourceLineId = posInt(line[sourceKey] ?? line.sourceLineId);
    const itemId = posInt(line.itemId);
    if (!sourceLineId && !itemId) throw new HttpError(`Return line ${index + 1} needs a source line or item`, 422);
    return {
      sourceLineId,
      itemId,
      dispatchLineId: sourceKey === "invoiceLineId" ? posInt(line.dispatchLineId ?? line.sourceDispatchLineId) : null,
      qty,
    };
  });
}

function addQty(map: Map<number, number>, id: number, qty: number): void {
  map.set(id, r3((map.get(id) ?? 0) + qty));
}

async function activeWarehouse(id: number, db: DbClient) {
  const warehouse = await db.warehouse.findUnique({ where: { id } });
  if (!warehouse || !warehouse.isActive) throw new HttpError(`Source warehouse ${id} is missing or inactive; reactivate it before processing the return`, 409);
  return warehouse;
}

async function dispatchWarehouse(line: DispatchSourceLine, db: DbClient): Promise<number> {
  if (line.warehouseId) return (await activeWarehouse(line.warehouseId, db)).id;
  const movements = await db.stockLedger.findMany({
    where: { refType: "DISPATCH", refId: line.challanId, itemId: line.itemId, qtyOut: { gt: 0 } },
    select: { warehouseId: true },
  });
  const ids = [...new Set(movements.map((row) => row.warehouseId))];
  if (ids.length !== 1) {
    throw new HttpError(`Dispatch line ${line.id} has no unambiguous original warehouse; repair its warehouse snapshot`, 409);
  }
  const id = (await activeWarehouse(ids[0], db)).id;
  await db.dispatchLine.update({ where: { id: line.id }, data: { warehouseId: id } });
  line.warehouseId = id;
  return id;
}

/**
 * Resolve the warehouse a purchase return must move stock out of.
 * Mirrors `dispatchWarehouse`: prefer the line's warehouse snapshot, else the
 * single warehouse recorded by the original GRN stock-in movements, and write
 * the resolved id back onto the GRN line so later returns stay deterministic.
 */
async function grnWarehouse(line: GrnSourceLine, db: DbClient): Promise<number> {
  if (line.warehouseId) return (await activeWarehouse(line.warehouseId, db)).id;
  const movements = await db.stockLedger.findMany({
    where: { refType: "GRN", refId: line.grnId, itemId: line.itemId, qtyIn: { gt: 0 } },
    select: { warehouseId: true },
  });
  const ids = [...new Set(movements.map((row) => row.warehouseId))];
  if (ids.length !== 1) {
    throw new HttpError(`GRN line ${line.id} has no unambiguous original warehouse; repair its warehouse snapshot`, 409);
  }
  const id = (await activeWarehouse(ids[0], db)).id;
  await db.grnLine.update({ where: { id: line.id }, data: { warehouseId: id } });
  line.warehouseId = id;
  return id;
}

/*
 * Round 3 · B9b: goods delivered on delivery challans billed into an invoice (supply / sample
 * challans, the kept part of approval challans) have no dispatch challan. A sales return of them
 * takes its source from those challans, FIFO by challan and line, net of the invoice's earlier
 * challan-sourced returns (return lines without a dispatch line), restocks into the challan's
 * warehouse and reverses COGS at the challan's unit cost. Used only for items the invoice has no
 * dispatch line for, so dispatch-sourced returns keep their rules unchanged.
 */
type BilledDcSource = { challanId: number; challanNumber: string; itemId: number; kept: number; warehouseId: number | null; unitCost: number };

/** Lines of the delivery challans billed into the invoice (same set as lib/fulfilment billedChallanQtyByItem). */
async function billedDcSources(invoiceId: number, db: DbClient): Promise<BilledDcSource[]> {
  const challans = await db.deliveryChallan.findMany({
    where: { invoiceId, status: { not: "CANCELLED" }, OR: [{ challanType: "NON_RETURNABLE" }, { purpose: "APPROVAL" }] },
    orderBy: { id: "asc" },
    select: {
      id: true, number: true, challanType: true, warehouseId: true, costJournalId: true,
      lines: { orderBy: { id: "asc" }, select: { itemId: true, qty: true, returnedQty: true } },
    },
  });
  const out: BilledDcSource[] = [];
  for (const dc of challans) {
    const costs = await dcUnitCosts(db, dc);
    for (const line of dc.lines) {
      if (!line.itemId) continue;
      const kept = Math.max(0, r3(Number(line.qty) - Number(line.returnedQty)));
      if (kept <= 0) continue;
      out.push({ challanId: dc.id, challanNumber: dc.number, itemId: line.itemId, kept, warehouseId: dc.warehouseId, unitCost: costs.get(line.itemId) ?? 0 });
    }
  }
  return out;
}

/** FIFO: `qty` of `itemId` after `consumed` was taken by earlier returns; null when the challans hold too little. */
function allocateBilledDc(sources: BilledDcSource[], itemId: number, consumed: number, qty: number): { source: BilledDcSource; qty: number }[] | null {
  let skip = consumed;
  let left = r3(qty);
  const out: { source: BilledDcSource; qty: number }[] = [];
  for (const source of sources) {
    if (source.itemId !== itemId) continue;
    let capacity = source.kept;
    if (skip > 0) {
      const used = Math.min(capacity, skip);
      capacity = r3(capacity - used);
      skip = r3(skip - used);
    }
    if (capacity <= 0.0005 || left <= 0.0005) continue;
    const take = r3(Math.min(capacity, left));
    out.push({ source, qty: take });
    left = r3(left - take);
  }
  return left > 0.001 ? null : out;
}

function billedDcDelivered(sources: BilledDcSource[], itemId: number): number {
  return r3(sources.filter((s) => s.itemId === itemId).reduce((sum, s) => sum + s.kept, 0));
}

async function dcWarehouse(source: BilledDcSource, db: DbClient): Promise<number> {
  if (source.warehouseId) return (await activeWarehouse(source.warehouseId, db)).id;
  return (await activeWarehouse((await requireWarehouse("WH-MAIN", db)).id, db)).id;
}

/** Challan-sourced (no dispatch line) return quantity per item over the given return lines. */
function challanSourcedQty(lines: { itemId: number; qty: unknown; sourceDispatchLineId: number | null }[], items: Set<number>): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of lines) if (line.sourceDispatchLineId === null && items.has(line.itemId)) addQty(out, line.itemId, Number(line.qty));
  return out;
}

/** The dispatch challans whose lines can be returned against an invoice: shipped against it or billed by it. */
function invoiceDispatchWhere(invoice: { id: number; dispatchId?: number | null; lines: { dispatchLineId?: number | null }[] }) {
  const lineIds = invoice.lines.map((line) => line.dispatchLineId).filter((id): id is number => typeof id === "number");
  return {
    status: { in: ["DISPATCHED" as const, "DELIVERED" as const] },
    OR: [
      { invoiceId: invoice.id },
      ...(invoice.dispatchId ? [{ id: invoice.dispatchId }] : []),
      ...(lineIds.length ? [{ lines: { some: { id: { in: lineIds } } } }] : []),
    ],
  };
}

export async function createSalesReturn(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const invoiceId = posInt(body.invoiceId);
  if (!invoiceId) throw new HttpError("Invoice is required", 422);
  const requests = parseRequests(body, "invoiceLineId");
  const date = dateOf(body.date);

  const doc = await prisma.$transaction(async (tx) => {
    const invoice = await tx.salesInvoice.findUnique({
      where: { id: invoiceId },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    if (!invoice) throw new HttpError("Invoice not found", 404);
    if (!RETURNABLE_INVOICE_STATUSES.includes(invoice.status)) {
      throw new HttpError(`Cannot return against a ${invoice.status} invoice`, 409);
    }
    // Round 3 · B9b: challans shipped against the invoice, plus the challan an invoice was raised from.
    const dispatches = await tx.dispatchChallan.findMany({
      where: invoiceDispatchWhere(invoice),
      include: { lines: { orderBy: { id: "asc" } } },
      orderBy: { id: "asc" },
    });
    const dispatchLines = dispatches.flatMap((challan) => challan.lines);
    const priorReturns = await tx.salesReturn.findMany({
      where: { invoiceId, status: { not: "CANCELLED" } },
      include: { lines: true },
    });

    let dcSources: BilledDcSource[] | null = null;
    const resolved: { request: RequestLine; invoiceLine: InvoiceSourceLine; dispatchLine: DispatchSourceLine | null }[] = [];
    for (const [index, request] of requests.entries()) {
      const invoiceCandidates = request.sourceLineId
        ? invoice.lines.filter((line) => line.id === request.sourceLineId)
        : invoice.lines.filter((line) => line.itemId === request.itemId);
      if (invoiceCandidates.length !== 1) {
        throw new HttpError(`Return line ${index + 1} needs one unambiguous invoiceLineId`, 422);
      }
      const invoiceLine = invoiceCandidates[0];
      if (request.itemId && request.itemId !== invoiceLine.itemId) throw new HttpError(`Return line ${index + 1} item does not match its invoice line`, 422);
      // An invoice line raised from a dispatch challan names its own dispatch line (and only that one).
      if (invoiceLine.dispatchLineId && request.dispatchLineId && request.dispatchLineId !== invoiceLine.dispatchLineId) {
        throw new HttpError(`Return line ${index + 1}: invoice line ${invoiceLine.id} billed dispatch line ${invoiceLine.dispatchLineId}, not ${request.dispatchLineId}`, 422);
      }
      const wantedDispatchLine = request.dispatchLineId ?? invoiceLine.dispatchLineId ?? null;
      const dispatchCandidates = wantedDispatchLine
        ? dispatchLines.filter((line) => line.id === wantedDispatchLine)
        : dispatchLines.filter((line) => line.itemId === invoiceLine.itemId);
      if (!dispatchCandidates.length) {
        if (!wantedDispatchLine) {
          dcSources ??= await billedDcSources(invoice.id, tx);
          if (dcSources.some((source) => source.itemId === invoiceLine.itemId)) {
            resolved.push({ request, invoiceLine, dispatchLine: null });
            continue;
          }
        }
        throw new HttpError(`Item ${invoiceLine.itemId} has no dispatched source line on invoice ${invoice.number}; dispatch it before returning stock`, 409);
      }
      if (dispatchCandidates.length !== 1) {
        throw new HttpError(`Return line ${index + 1} needs one unambiguous dispatchLineId`, 422);
      }
      const dispatchLine = dispatchCandidates[0];
      if (dispatchLine.itemId !== invoiceLine.itemId) throw new HttpError(`Return line ${index + 1} dispatch item does not match its invoice line`, 422);
      resolved.push({ request, invoiceLine, dispatchLine });
    }

    const relevantItems = new Set(resolved.map((line) => line.invoiceLine.itemId));
    const dispatchItems = new Set(resolved.filter((line) => line.dispatchLine).map((line) => line.invoiceLine.itemId));
    const invoiceRemaining = remainingQuantities(
      invoice.lines,
      priorReturns.flatMap((ret) => ret.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.invoiceLineId }))),
      relevantItems,
      "Invoice",
    );
    const dispatchRemaining = remainingQuantities(
      dispatchLines,
      priorReturns.flatMap((ret) => ret.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.sourceDispatchLineId }))),
      dispatchItems,
      "Dispatch",
    );

    const requestedInvoice = new Map<number, number>();
    const requestedDispatch = new Map<number, number>();
    const pairs = new Map<string, { invoiceLine: InvoiceSourceLine; dispatchLine: DispatchSourceLine; qty: number }>();
    for (const line of resolved) {
      addQty(requestedInvoice, line.invoiceLine.id, line.request.qty);
      if (!line.dispatchLine) continue;
      addQty(requestedDispatch, line.dispatchLine.id, line.request.qty);
      const key = `${line.invoiceLine.id}:${line.dispatchLine.id}`;
      const pair = pairs.get(key) ?? { invoiceLine: line.invoiceLine, dispatchLine: line.dispatchLine, qty: 0 };
      pair.qty = r3(pair.qty + line.request.qty);
      pairs.set(key, pair);
    }
    for (const [id, qty] of requestedInvoice) {
      const remaining = invoiceRemaining.get(id) ?? 0;
      if (qty > remaining + 0.001) throw new HttpError(`Return exceeds invoice line ${id}: remaining ${remaining}, requested ${qty}`, 422);
    }
    for (const [id, qty] of requestedDispatch) {
      const remaining = dispatchRemaining.get(id) ?? 0;
      if (qty > remaining + 0.001) throw new HttpError(`Return exceeds dispatch line ${id}: remaining ${remaining}, requested ${qty}`, 422);
    }

    // A zero-rated invoice (export / SEZ under LUT, or nil-rated goods) gets a credit note without GST.
    const zeroRated = Number(invoice.cgst) + Number(invoice.sgst) + Number(invoice.igst) <= 0;
    const returnLines = [] as { itemId: number; invoiceLineId: number; sourceDispatchLineId: number | null; warehouseId: number; qty: number; rate: number; gstRate: number; amount: number }[];
    for (const pair of pairs.values()) {
      const warehouseId = await dispatchWarehouse(pair.dispatchLine, tx);
      const rate = returnUnitRate(pair.invoiceLine);
      const gstRate = zeroRated ? 0 : Number(pair.invoiceLine.gstRate);
      if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(gstRate) || gstRate < 0) {
        throw new HttpError(`Invoice line ${pair.invoiceLine.id} has an invalid rate/GST snapshot`, 409);
      }
      returnLines.push({
        itemId: pair.invoiceLine.itemId,
        invoiceLineId: pair.invoiceLine.id,
        sourceDispatchLineId: pair.dispatchLine.id,
        warehouseId,
        qty: pair.qty,
        rate,
        gstRate,
        amount: returnAmount(pair.invoiceLine, pair.qty),
      });
    }
    // Round 3 · B9b: goods delivered on billed delivery challans, one return line per challan (FIFO).
    const fromChallans = resolved.filter((line) => !line.dispatchLine);
    if (fromChallans.length) {
      const sources = dcSources ?? await billedDcSources(invoice.id, tx);
      const challanItems = new Set(fromChallans.map((line) => line.invoiceLine.itemId));
      const consumed = challanSourcedQty(priorReturns.flatMap((ret) => ret.lines), challanItems);
      for (const line of fromChallans) {
        const itemId = line.invoiceLine.itemId;
        const before = consumed.get(itemId) ?? 0;
        const chunks = allocateBilledDc(sources, itemId, before, line.request.qty);
        if (!chunks) {
          throw new HttpError(
            `Return exceeds the goods delivered on the delivery challans billed in invoice ${invoice.number} for item ${itemId}: delivered ${billedDcDelivered(sources, itemId)}, already returned ${before}, requested ${line.request.qty}`,
            422,
          );
        }
        addQty(consumed, itemId, line.request.qty);
        const rate = returnUnitRate(line.invoiceLine);
        const gstRate = zeroRated ? 0 : Number(line.invoiceLine.gstRate);
        if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(gstRate) || gstRate < 0) {
          throw new HttpError(`Invoice line ${line.invoiceLine.id} has an invalid rate/GST snapshot`, 409);
        }
        for (const chunk of chunks) {
          returnLines.push({
            itemId,
            invoiceLineId: line.invoiceLine.id,
            sourceDispatchLineId: null,
            warehouseId: await dcWarehouse(chunk.source, tx),
            qty: chunk.qty,
            rate,
            gstRate,
            amount: returnAmount(line.invoiceLine, chunk.qty),
          });
        }
      }
    }

    const priorGross = r2(priorReturns.reduce((sum, ret) => sum + Number(ret.subtotal), 0));
    const priorDiscount = r2(priorReturns.reduce((sum, ret) => sum + Number(ret.discount), 0));
    const priorRoundOff = r2(priorReturns.reduce((sum, ret) => sum + Number(ret.roundOff), 0));
    const gross = r2(returnLines.reduce((sum, line) => sum + line.amount, 0));
    const fullyReturned = invoice.lines.every((line) => {
      const priorQty = r3(Number(line.qty) - (invoiceRemaining.get(line.id) ?? 0));
      return r3(priorQty + (requestedInvoice.get(line.id) ?? 0)) >= Number(line.qty) - 0.001;
    });
    const remainingDiscount = r2(Number(invoice.discount) - priorDiscount);
    if (remainingDiscount < -0.01) throw new HttpError("Existing returns already exceed the invoice discount", 409);
    const proportionalDiscount = Number(invoice.subtotal) > 0
      ? r2(Number(invoice.discount) * (priorGross + gross) / Number(invoice.subtotal)) - priorDiscount
      : 0;
    const discount = r2(Math.max(0, Math.min(gross, remainingDiscount, fullyReturned ? remainingDiscount : proportionalDiscount)));
    const roundOff = fullyReturned ? r2(Number(invoice.roundOff) - priorRoundOff) : 0;
    if (Number(invoice.igst) > 0 && (Number(invoice.cgst) > 0 || Number(invoice.sgst) > 0)) {
      throw new HttpError("Invoice has a mixed CGST/SGST and IGST snapshot; repair it before returning", 409);
    }
    const totals = computeTaxTotals(returnLines, Number(invoice.igst) === 0, discount);
    const total = r2(totals.total + roundOff);
    if (total < 0) throw new HttpError("Sales return total cannot be negative", 422);

    const number = await nextNumber("SR", tx);
    const created = await tx.salesReturn.create({
      data: {
        number,
        date,
        invoiceId,
        partyId: invoice.partyId,
        status: "DRAFT",
        subtotal: totals.subtotal,
        discount: totals.discount,
        roundOff,
        cgst: totals.cgst,
        sgst: totals.sgst,
        igst: totals.igst,
        total,
        reason: optionalStr(body.reason),
        notes: optionalStr(body.notes),
        lines: { create: returnLines },
      },
    });
    await audit(user.email, "CREATE", "SalesReturn", created.id, tx);
    return created;
  });
  return ok({ id: doc.id });
}

export async function createPurchaseReturn(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const grnId = posInt(body.grnId);
  if (!grnId) throw new HttpError("GRN is required", 422);
  const requests = parseRequests(body, "grnLineId");
  const date = dateOf(body.date);

  const doc = await prisma.$transaction(async (tx) => {
    const grn = await tx.gRN.findUnique({ where: { id: grnId }, include: { lines: { orderBy: { id: "asc" } } } });
    if (!grn) throw new HttpError("GRN not found", 404);
    if (grn.status !== "ACCEPTED") throw new HttpError("Can only return against an accepted GRN", 409);
    const vendorBills = await tx.vendorBill.findMany({
      where: { grnId, status: { in: POSTED_VENDOR_BILL_STATUSES } },
      select: { id: true, number: true },
    });
    if (vendorBills.length > 1) throw new HttpError("GRN has multiple posted vendor bills; repair bill uniqueness before returning", 409);
    const vendorBillId = vendorBills[0]?.id ?? null;
    const priorReturns = await tx.purchaseReturn.findMany({
      where: { grnId, status: { not: "CANCELLED" } },
      include: { lines: true },
    });
    const resolved = requests.map((request, index) => {
      const candidates = request.sourceLineId
        ? grn.lines.filter((line) => line.id === request.sourceLineId)
        : grn.lines.filter((line) => line.itemId === request.itemId);
      if (candidates.length !== 1) throw new HttpError(`Return line ${index + 1} needs one unambiguous grnLineId`, 422);
      const line = candidates[0];
      if (request.itemId && request.itemId !== line.itemId) throw new HttpError(`Return line ${index + 1} item does not match its GRN line`, 422);
      return { request, line };
    });
    const relevantItems = new Set(resolved.map((line) => line.line.itemId));
    const acceptedLines = grn.lines.map((line) => ({ ...line, qty: line.qtyAccepted }));
    const remaining = remainingQuantities(
      acceptedLines,
      priorReturns.flatMap((ret) => ret.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.grnLineId }))),
      relevantItems,
      "GRN",
    );
    const requested = new Map<number, number>();
    for (const line of resolved) addQty(requested, line.line.id, line.request.qty);
    for (const [id, qty] of requested) {
      const available = remaining.get(id) ?? 0;
      if (qty > available + 0.001) throw new HttpError(`Return exceeds GRN line ${id}: accepted remaining ${available}, requested ${qty}`, 422);
    }

    const returnLines = [] as { itemId: number; grnLineId: number; warehouseId: number; qty: number; rate: number; gstRate: number; amount: number }[];
    const taxOrientations = new Set<boolean>();
    for (const line of resolved) {
      const source = line.line;
      const warehouseId = await grnWarehouse(source, tx);
      const rate = r2(Number(source.rate ?? 0));
      if (source.gstRate === null || source.intraState === null) {
        throw new HttpError(`GRN line ${source.id} has no complete legacy GST snapshot; new receipts snapshot tax automatically`, 409);
      }
      const gstRate = Number(source.gstRate);
      if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(gstRate) || gstRate < 0) {
        throw new HttpError(`GRN line ${source.id} has an invalid rate/GST snapshot`, 409);
      }
      taxOrientations.add(source.intraState);
      returnLines.push({
        itemId: source.itemId,
        grnLineId: source.id,
        warehouseId,
        qty: line.request.qty,
        rate,
        gstRate,
        amount: r2(line.request.qty * rate),
      });
    }
    if (taxOrientations.size !== 1) throw new HttpError("A purchase return cannot mix inter-state and intra-state GRN lines", 422);
    const totals = computeTaxTotals(returnLines, [...taxOrientations][0] ?? true);
    const number = await nextNumber("PR", tx);
    const created = await tx.purchaseReturn.create({
      data: {
        number,
        date,
        grnId,
        vendorBillId,
        partyId: grn.partyId,
        status: "DRAFT",
        subtotal: totals.subtotal,
        cgst: totals.cgst,
        sgst: totals.sgst,
        igst: totals.igst,
        total: totals.total,
        notes: optionalStr(body.notes),
        lines: { create: returnLines },
      },
    });
    await audit(user.email, "CREATE", "PurchaseReturn", created.id, tx);
    return created;
  });
  return ok({ id: doc.id });
}

export async function processSalesReturn(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const ret = await tx.salesReturn.findUnique({ where: { id }, include: { lines: true } });
    if (!ret) throw new HttpError("Sales return not found", 404);
    if (!['DRAFT', 'APPROVED'].includes(ret.status)) throw new HttpError(`Sales return is already ${ret.status}`, 409);
    const invoice = await tx.salesInvoice.findUnique({
      where: { id: ret.invoiceId },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    if (!invoice) throw new HttpError("Source invoice not found", 404);
    if (!RETURNABLE_INVOICE_STATUSES.includes(invoice.status)) {
      throw new HttpError(`Cannot process a return against a ${invoice.status} invoice`, 409);
    }
    // Round 3 · B9b: challans shipped against the invoice, plus the challan an invoice was raised from.
    const dispatches = await tx.dispatchChallan.findMany({
      where: invoiceDispatchWhere(invoice),
      include: { lines: { orderBy: { id: "asc" } } },
      orderBy: { id: "asc" },
    });
    const dispatchLines = dispatches.flatMap((challan) => challan.lines);
    const priorReturns = await tx.salesReturn.findMany({
      where: { invoiceId: invoice.id, id: { not: ret.id }, status: { not: "CANCELLED" } },
      include: { lines: true },
    });
    // Round 3 · B9b: lines without a dispatch line restock goods of billed delivery challans when the
    // invoice has no dispatch line for the item. The same FIFO as on create: earlier returns first.
    const challanPlan = new Map<number, { source: BilledDcSource; qty: number }[]>();
    const unlinked = ret.lines.filter((line) => !line.sourceDispatchLineId).sort((a, b) => a.id - b.id);
    if (unlinked.length) {
      const sources = await billedDcSources(invoice.id, tx);
      const items = new Set(unlinked.map((line) => line.itemId));
      const consumed = challanSourcedQty(priorReturns.filter((row) => row.id < ret.id).flatMap((row) => row.lines), items);
      for (const line of unlinked) {
        const fromChallan = Boolean(line.invoiceLineId)
          && !dispatchLines.some((source) => source.itemId === line.itemId)
          && sources.some((source) => source.itemId === line.itemId);
        if (!fromChallan) {
          throw new HttpError(`Sales return line ${line.id} lacks invoice/dispatch lineage; recreate it from the source lines`, 409);
        }
        const before = consumed.get(line.itemId) ?? 0;
        const chunks = allocateBilledDc(sources, line.itemId, before, Number(line.qty));
        if (!chunks) {
          throw new HttpError(
            `Processed returns would exceed the goods delivered on the delivery challans billed in invoice ${invoice.number} for item ${line.itemId}: delivered ${billedDcDelivered(sources, line.itemId)}, already returned ${before}, requested ${r3(Number(line.qty))}`,
            422,
          );
        }
        addQty(consumed, line.itemId, Number(line.qty));
        challanPlan.set(line.id, chunks);
      }
    }
    const relevantItems = new Set(ret.lines.map((line) => line.itemId));
    const dispatchItems = new Set(ret.lines.filter((line) => line.sourceDispatchLineId).map((line) => line.itemId));
    const invoiceRemaining = remainingQuantities(
      invoice.lines,
      priorReturns.flatMap((row) => row.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.invoiceLineId }))),
      relevantItems,
      "Invoice",
    );
    const dispatchRemaining = remainingQuantities(
      dispatchLines,
      priorReturns.flatMap((row) => row.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.sourceDispatchLineId }))),
      dispatchItems,
      "Dispatch",
    );
    const requestedInvoice = new Map<number, number>();
    const requestedDispatch = new Map<number, number>();
    for (const line of ret.lines) {
      if (!line.invoiceLineId || (!line.sourceDispatchLineId && !challanPlan.has(line.id))) {
        throw new HttpError(`Sales return line ${line.id} lacks invoice/dispatch lineage; recreate it from the source lines`, 409);
      }
      addQty(requestedInvoice, line.invoiceLineId, Number(line.qty));
      if (line.sourceDispatchLineId) addQty(requestedDispatch, line.sourceDispatchLineId, Number(line.qty));
    }
    for (const [sourceId, qty] of requestedInvoice) {
      const remaining = invoiceRemaining.get(sourceId) ?? 0;
      if (qty > remaining + 0.001) throw new HttpError(`Processed returns would exceed invoice line ${sourceId}: remaining ${remaining}, requested ${qty}`, 422);
    }
    for (const [sourceId, qty] of requestedDispatch) {
      const remaining = dispatchRemaining.get(sourceId) ?? 0;
      if (qty > remaining + 0.001) throw new HttpError(`Processed returns would exceed dispatch line ${sourceId}: remaining ${remaining}, requested ${qty}`, 422);
    }
    const claim = await tx.salesReturn.updateMany({ where: { id, status: { in: ["DRAFT", "APPROVED"] } }, data: { status: "PROCESSED" } });
    if (claim.count !== 1) throw new HttpError("Sales return already processed", 409);

    let restockValue = 0;
    for (const line of ret.lines) {
      const chunks = challanPlan.get(line.id);
      if (line.invoiceLineId && !line.sourceDispatchLineId && chunks) {
        // Round 3 · B9b: back into the delivery challan's store at the challan's unit cost.
        const invoiceLine = await tx.salesInvoiceLine.findUnique({ where: { id: line.invoiceLineId } });
        if (!invoiceLine || invoiceLine.invoiceId !== ret.invoiceId || invoiceLine.itemId !== line.itemId) {
          throw new HttpError(`Sales return line ${line.id} no longer matches its invoice line`, 409);
        }
        const warehouseId = line.warehouseId ? (await activeWarehouse(line.warehouseId, tx)).id : await dcWarehouse(chunks[0].source, tx);
        if (line.warehouseId !== warehouseId) await tx.salesReturnLine.update({ where: { id: line.id }, data: { warehouseId } });
        await postMovement({
          itemId: line.itemId,
          warehouseId,
          date: dateOf(ret.date),
          refType: "SALES_RETURN",
          refId: ret.id,
          refNo: ret.number,
          qtyIn: Number(line.qty),
        }, tx);
        restockValue = r2(restockValue + chunks.reduce((sum, chunk) => sum + chunk.qty * chunk.source.unitCost, 0));
        continue;
      }
      if (!line.invoiceLineId || !line.sourceDispatchLineId) {
        throw new HttpError(`Sales return line ${line.id} lacks invoice/dispatch lineage; recreate it from the source lines`, 409);
      }
      const [invoiceLine, dispatchLine] = await Promise.all([
        tx.salesInvoiceLine.findUnique({ where: { id: line.invoiceLineId } }),
        tx.dispatchLine.findUnique({ where: { id: line.sourceDispatchLineId }, include: { challan: true } }),
      ]);
      if (!invoiceLine || invoiceLine.invoiceId !== ret.invoiceId || invoiceLine.itemId !== line.itemId) {
        throw new HttpError(`Sales return line ${line.id} no longer matches its invoice line`, 409);
      }
      // Round 3 · B9b: a challan an invoice was raised from (dispatchId / the line's dispatchLineId) counts too.
      const billedBy = Boolean(dispatchLine && (dispatchLine.challan.invoiceId === ret.invoiceId
        || invoice.dispatchId === dispatchLine.challanId
        || invoice.lines.some((source) => source.dispatchLineId === dispatchLine.id)));
      if (!dispatchLine || !billedBy || dispatchLine.itemId !== line.itemId || !["DISPATCHED", "DELIVERED"].includes(dispatchLine.challan.status)) {
        throw new HttpError(`Sales return line ${line.id} no longer matches a dispatched source line`, 409);
      }
      const warehouseId = line.warehouseId ?? await dispatchWarehouse(dispatchLine, tx);
      if (line.warehouseId !== warehouseId) await tx.salesReturnLine.update({ where: { id: line.id }, data: { warehouseId } });
      await postMovement({
        itemId: line.itemId,
        warehouseId,
        date: dateOf(ret.date),
        refType: "SALES_RETURN",
        refId: ret.id,
        refNo: ret.number,
        qtyIn: Number(line.qty),
      }, tx);
      // Restocked goods leave COGS at the unit cost their dispatch relieved
      // (legacy dispatches without a cost snapshot posted no COGS to reverse).
      restockValue = r2(restockValue + Number(line.qty) * Number(dispatchLine.unitCost ?? 0));
    }
    await autoJournalStockValue(dateOf(ret.date), `Sales return ${ret.number} restock (COGS reversal)`, restockValue, ACC.Cogs, tx);
    await autoJournalSalesReturn({
      number: ret.number,
      date: dateOf(ret.date),
      subtotal: Number(ret.subtotal),
      discount: Number(ret.discount),
      roundOff: Number(ret.roundOff),
      cgst: Number(ret.cgst),
      sgst: Number(ret.sgst),
      igst: Number(ret.igst),
      total: Number(ret.total),
    }, tx);
    await recalcInvoiceStatus(ret.invoiceId, tx);
    await createNoteRecord({
      kind: "CREDIT",
      partyId: ret.partyId,
      refType: "SALES_RETURN",
      refId: ret.id,
      refNo: ret.number,
      qty: ret.lines.reduce((sum, line) => sum + Number(line.qty), 0),
      amount: Number(ret.total),
      reason: ret.reason ?? `Sales return ${ret.number}`,
      date: dateOf(ret.date),
      postJournal: false,
    }, tx);
    await audit(user.email, "PROCESS", "SalesReturn", id, tx);
  });
  return ok({ id });
}

export async function processPurchaseReturn(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const ret = await tx.purchaseReturn.findUnique({ where: { id }, include: { lines: true } });
    if (!ret) throw new HttpError("Purchase return not found", 404);
    if (!['DRAFT', 'APPROVED'].includes(ret.status)) throw new HttpError(`Purchase return is already ${ret.status}`, 409);
    const grn = await tx.gRN.findUnique({
      where: { id: ret.grnId },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    if (!grn) throw new HttpError("Source GRN not found", 404);
    if (grn.status !== "ACCEPTED") throw new HttpError("Can only process a return against an accepted GRN", 409);
    const priorReturns = await tx.purchaseReturn.findMany({
      where: { grnId: grn.id, id: { not: ret.id }, status: { not: "CANCELLED" } },
      include: { lines: true },
    });
    const remaining = remainingQuantities(
      grn.lines.map((line) => ({ ...line, qty: line.qtyAccepted })),
      priorReturns.flatMap((row) => row.lines.map((line) => ({ itemId: line.itemId, qty: line.qty, sourceId: line.grnLineId }))),
      new Set(ret.lines.map((line) => line.itemId)),
      "GRN",
    );
    const requested = new Map<number, number>();
    for (const line of ret.lines) {
      if (!line.grnLineId) throw new HttpError(`Purchase return line ${line.id} lacks GRN lineage; recreate it from the source line`, 409);
      addQty(requested, line.grnLineId, Number(line.qty));
    }
    for (const [sourceId, qty] of requested) {
      const available = remaining.get(sourceId) ?? 0;
      if (qty > available + 0.001) throw new HttpError(`Processed returns would exceed GRN line ${sourceId}: remaining ${available}, requested ${qty}`, 422);
    }
    const claim = await tx.purchaseReturn.updateMany({ where: { id, status: { in: ["DRAFT", "APPROVED"] } }, data: { status: "PROCESSED" } });
    if (claim.count !== 1) throw new HttpError("Purchase return already processed", 409);
    const vendorBills = await tx.vendorBill.findMany({
      where: { grnId: ret.grnId, status: { in: POSTED_VENDOR_BILL_STATUSES } },
      select: { id: true },
    });
    if (vendorBills.length > 1) throw new HttpError("GRN has multiple posted vendor bills; repair bill uniqueness before returning", 409);
    if (ret.vendorBillId && !vendorBills.some((bill) => bill.id === ret.vendorBillId)) {
      throw new HttpError("The linked vendor bill is no longer posted; restore it or repair the return link", 409);
    }
    const vendorBillId = ret.vendorBillId ?? vendorBills[0]?.id ?? null;
    if (!ret.vendorBillId && vendorBillId) {
      await tx.purchaseReturn.update({ where: { id: ret.id }, data: { vendorBillId } });
    }

    for (const line of ret.lines) {
      if (!line.grnLineId) throw new HttpError(`Purchase return line ${line.id} lacks GRN lineage; recreate it from the source line`, 409);
      const source = await tx.grnLine.findUnique({ where: { id: line.grnLineId } });
      if (!source || source.grnId !== ret.grnId || source.itemId !== line.itemId) {
        throw new HttpError(`Purchase return line ${line.id} no longer matches its GRN line`, 409);
      }
      const warehouseId = line.warehouseId ?? await grnWarehouse(source, tx);
      if (line.warehouseId !== warehouseId) await tx.purchaseReturnLine.update({ where: { id: line.id }, data: { warehouseId } });
      await postMovement({
        itemId: line.itemId,
        warehouseId,
        date: dateOf(ret.date),
        refType: "GRN_RETURN",
        refId: ret.id,
        refNo: ret.number,
        qtyOut: Number(line.qty),
      }, tx);
    }
    await autoJournalPurchaseReturn({
      number: ret.number,
      date: dateOf(ret.date),
      subtotal: Number(ret.subtotal),
      cgst: Number(ret.cgst),
      sgst: Number(ret.sgst),
      igst: Number(ret.igst),
      total: Number(ret.total),
      unbilledGrn: !vendorBillId,
    }, tx);
    if (vendorBillId) await recalcVendorBillStatus(vendorBillId, tx);
    await createNoteRecord({
      kind: "CREDIT",
      partyId: ret.partyId,
      refType: "PURCHASE_RETURN",
      refId: ret.id,
      refNo: ret.number,
      qty: ret.lines.reduce((sum, line) => sum + Number(line.qty), 0),
      amount: Number(ret.total),
      reason: `Purchase return ${ret.number}`,
      date: dateOf(ret.date),
      postJournal: false,
    }, tx);
    await audit(user.email, "PROCESS", "PurchaseReturn", id, tx);
  });
  return ok({ id });
}
