import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, num, ok, optionalDate, optionalStr, posInt } from "@/lib/api";
import { allocateDocNumber } from "@/lib/numbering";
import { computeDocTotals, resolveSupply } from "@/lib/tax";
import { autoJournalInvoice } from "@/lib/journal";
import { can } from "@/lib/permissions";
import { businessDay, todayISO } from "@/lib/format";
import { recomputeSalesOrderStatus, undeliveredInvoiceQty } from "@/lib/fulfilment";
import { CreditLimitError } from "@/lib/creditExposure";
import { EXPORT_POS, isExportSupply, isLutSupply, lineAmount, nearestRupeeRoundOff } from "@/lib/salesPricing";
import { assertInvoiceBillToCurrent, resolveInvoiceTransactionLink } from "./jobworkTransactions";
import { directInvoiceCreditGate, invoiceHeaderDefaults, recordInvoiceCreditOverride } from "./salesFlow";
import { itemGstMap, linesOf, r2, r3, resolveGstRate, sumQtyByItem } from "./helpers";
import {
  chargeColumns,
  lineDiscountPct,
  parseInvoiceExtras,
  parsePricing,
  resolveShipTo,
  termsFor,
  type InvoiceExtraInput,
  type PricingInput,
  type ShipTo,
} from "./salesPricing";

/*
 * Round 3 · B9b invoiceFromDispatch — the sales-invoice create / issue path, and billing the goods
 * a dispatch challan shipped.
 *
 *  - createInvoiceTx(tx, body, user) is the one invoice create path: createDoc("invoices") wraps it
 *    in a transaction (createInvoice), delivery-challan billing calls it inside its own. With a
 *    `dispatchId` the invoice bills a DISPATCHED / DELIVERED challan: same customer, every goods line
 *    tied to a line of that challan (dispatchLineId, inferred when the item is on one line only), and
 *    never more than shipped − already invoiced on that line (422). Service lines (freight,
 *    installation) may ride along without a dispatch line.
 *  - issueInvoice(id, user): DRAFT → ISSUED. Claims DispatchLine.invoicedQty with a guarded
 *    increment (409 when another invoice got there first), links the challan to its first invoice
 *    (DispatchChallan.invoiceId, only while empty) and re-runs the sales-order completion rule.
 *  - dispatchBillingPreview / dispatchInvoiceDraft: what a challan still has to bill, at the sales
 *    order line's rate and GST (else the item's), net of issued invoices, draft invoices and the
 *    order's own invoices that are not tied to a delivery (FIFO over the order's challans).
 *  - createInvoiceFromDispatch: POST /dispatch/:id/create-invoice, the one-click draft for that.
 *  - dispatchUnbilledReport: GET /reports/dispatch-unbilled, shipped but not billed yet.
 */

type Tx = Prisma.TransactionClient;
const EPS = 0.0005;
const BILLABLE_DISPATCH_STATUSES = ["DISPATCHED", "DELIVERED"] as const;
const isBillableStatus = (status: string) => (BILLABLE_DISPATCH_STATUSES as readonly string[]).includes(status);
const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const addTo = (map: Map<number, number>, key: number, qty: number) => map.set(key, r3((map.get(key) ?? 0) + qty));

/** Optional positive id: "", null and undefined are "not given"; anything else must be a positive integer. */
const idField = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === null || v === undefined || v === "") return null;
    const x = Number(v);
    return Number.isSafeInteger(x) && x > 0 ? x : -1;
  })
  .refine((v) => v !== -1, "invalid id");

/* ═════════════════════════ invoice create ═════════════════════════ */

type InvoiceLineInput = {
  itemId: number;
  description: string;
  qty: number;
  rate: number;
  rawGst: unknown;
  dispatchLineId: number | null;
  /** Round 6: line discount % (null: not given — the sales order line's, else 0). */
  discountPct: number | null;
};

export type InvoiceInput = {
  partyId: number;
  date: Date;
  lines: InvoiceLineInput[];
  discount: number;
  /** Round 6: false when the body has no `discount` (an invoice from an order then takes its share). */
  discountGiven: boolean;
  roundOff: number;
  salesOrderId: number | null;
  transactionId: number | null;
  jobcardId: number | null;
  dispatchId: number | null;
  /** Round 6: charges, terms, ship-to, place of supply / supply type, round-off toggle, credit override. */
  pricing: PricingInput;
  extras: InvoiceExtraInput;
};

type ParsedInvoice = { ok: true; input: InvoiceInput } | { ok: false; message: string; status: number };

/** The invoice body, read exactly as createDoc("invoices") always read it, plus dispatchId / dispatchLineId and the round-6 pricing fields. */
export function parseInvoiceInput(body: Record<string, unknown>): ParsedInvoice {
  const date = dateOf(body.date);
  const partyId = posInt(body.partyId);
  if (!partyId) return { ok: false, message: "Select a customer", status: 400 };
  const lines: InvoiceLineInput[] = [];
  let pricing: PricingInput;
  let extras: InvoiceExtraInput;
  try {
    for (const [index, l] of linesOf(body).entries()) {
      const itemId = posInt(l.itemId);
      const qty = num(l.qty);
      const rate = num(l.rate);
      if (!itemId || !(qty > 0) || !(rate >= 0)) continue;
      const dispatchLine = idField.safeParse(l.dispatchLineId);
      if (!dispatchLine.success) return { ok: false, message: `Line ${index + 1}: invalid dispatch line`, status: 422 };
      const discountPct = lineDiscountPct(l.discountPct, index);
      lines.push({ itemId, description: optionalStr(l.description) ?? "", qty, rate, rawGst: l.gstRate, dispatchLineId: dispatchLine.data, discountPct });
    }
    pricing = parsePricing(body);
    extras = parseInvoiceExtras(body);
  } catch (err) {
    if (err instanceof HttpError) return { ok: false, message: err.message, status: err.status };
    throw err;
  }
  if (!lines.length) return { ok: false, message: "Add at least one valid line", status: 400 };
  const discount = Math.max(0, num(body.discount));
  const roundOff = r2(num(body.roundOff));
  if (Math.abs(roundOff) > 10) return { ok: false, message: "Round-off must be between -10.00 and +10.00", status: 422 };
  const dispatch = idField.safeParse(body.dispatchId);
  if (!dispatch.success) return { ok: false, message: "Invalid dispatch challan", status: 422 };
  if (!dispatch.data && lines.some((l) => l.dispatchLineId)) {
    return { ok: false, message: "Lines that bill a dispatch line need the dispatch challan (dispatchId)", status: 422 };
  }
  return {
    ok: true,
    input: {
      partyId,
      date,
      lines,
      discount,
      // Blank = not given: an invoice against a discounted order then bills its share of that discount.
      discountGiven: body.discount !== undefined && body.discount !== null && body.discount !== "",
      roundOff,
      salesOrderId: posInt(body.salesOrderId),
      transactionId: posInt(body.transactionId),
      jobcardId: posInt(body.jobcardId),
      dispatchId: dispatch.data,
      pricing,
      extras,
    },
  };
}

export type CreatedInvoice = { id: number; number: string };

/**
 * POST /invoices (createDoc "invoices"): validation failures before the transaction come back as a
 * Response; a direct invoice over the customer's credit limit answers 409 with the CREDIT_LIMIT payload.
 */
export async function createInvoice(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const parsed = parseInvoiceInput(body);
  if (!parsed.ok) return bad(parsed.message, parsed.status);
  const input = parsed.input;
  try {
    const doc = await prisma.$transaction((tx) => createParsedInvoiceTx(tx, input, body, user));
    return ok({ id: doc.id });
  } catch (err) {
    if (err instanceof CreditLimitError) return ok(err.payload, 409);
    throw err;
  }
}

/** How an invoice is raised; set by the server's own callers, never read from the request body. */
type InvoiceCreateOpts = {
  /** The goods already left on a delivery challan: billing them is not new credit, so no credit-limit gate. */
  goodsDelivered?: boolean;
};

/** The DRAFT sales invoice inside the caller's transaction; every failure is a thrown HttpError. */
export async function createInvoiceTx(tx: Tx, body: Record<string, unknown>, user: SessionUser, opts: InvoiceCreateOpts = {}): Promise<CreatedInvoice> {
  const parsed = parseInvoiceInput(body);
  if (!parsed.ok) throw new HttpError(parsed.message, parsed.status);
  return createParsedInvoiceTx(tx, parsed.input, body, user, opts);
}

type TransactionLink = Awaited<ReturnType<typeof resolveInvoiceTransactionLink>>;
type DispatchBillingLink = {
  id: number;
  number: string;
  salesOrderId: number | null;
  lineIds: (number | null)[];
  /** Round 6: the sales order line each billed dispatch line ships (for the line discount carry). */
  soLineIds: (number | null)[];
  shipToAddressId: number | null;
};
type NewInvoiceLine = {
  itemId: number;
  description: string;
  qty: number;
  rate: number;
  gstRate: number;
  discountPct: number;
  amount: number;
  hsnCode: string | null;
  uom: string | null;
  dispatchLineId?: number;
};

/** A ship-to carried from the order / challan: kept when it belongs to the invoice's customer, else dropped. */
async function carriedShipTo(tx: Tx, partyId: number, id: number | null | undefined): Promise<ShipTo | null> {
  if (!id) return null;
  const a = await tx.partyAddress.findUnique({ where: { id }, select: { id: true, partyId: true, stateCode: true, label: true } });
  return a && a.partyId === partyId ? { id: a.id, stateCode: a.stateCode, label: a.label } : null;
}

async function createParsedInvoiceTx(tx: Tx, input: InvoiceInput, body: Record<string, unknown>, user: SessionUser, opts: InvoiceCreateOpts = {}): Promise<CreatedInvoice> {
  const { partyId, date, transactionId, jobcardId, pricing, extras } = input;
  let roundOff = input.roundOff;
  const parsed = input.lines;
  const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true, creditDays: true } });
  if (!party || party.type === "SUPPLIER") throw new HttpError("Select a customer", 400);
  const transactionLink = await resolveInvoiceTransactionLink(tx, {
    transactionId,
    jobcardId,
    inwardMovementId: posInt(body.inwardMovementId),
    partyId,
    lines: parsed.map((line) => ({ itemId: line.itemId ?? 0, qty: line.qty })),
  });
  let salesOrderId = input.salesOrderId;
  const dispatch = input.dispatchId ? await assertDispatchBillable(tx, input, salesOrderId, transactionLink) : null;
  if (dispatch) salesOrderId = dispatch.salesOrderId;
  // Round 6: the order and its earlier invoices also give the defaults for discounts, charges and ship-to.
  let order: Prisma.SalesOrderGetPayload<{ include: { lines: true } }> | null = null;
  let orderInvoices: { discount: Prisma.Decimal; lines: { itemId: number; qty: Prisma.Decimal }[] }[] = [];
  if (salesOrderId) {
    const so = await tx.salesOrder.findUnique({ where: { id: salesOrderId }, include: { lines: true } });
    if (!so) throw new HttpError("Sales order not found", 404);
    order = so;
    if (so.partyId !== partyId && !transactionLink) {
      throw new HttpError(`Sales order ${so.number} belongs to another customer`, 400);
    }
    if (transactionLink && so.partyId !== transactionLink.transaction.outwardPartyId) {
      throw new HttpError(`Linked sales order ${so.number} must belong to the transaction Outward Party; Bill To may be different`, 422);
    }
    if (["DRAFT", "CANCELLED"].includes(so.status)) {
      throw new HttpError(`Confirm the sales order before invoicing (current status: ${so.status})`, 409);
    }
    const ordered = sumQtyByItem(so.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })));
    const priorInvoices = await tx.salesInvoice.findMany({
      where: { salesOrderId, status: { not: "CANCELLED" } },
      include: { lines: true },
    });
    orderInvoices = priorInvoices;
    const invoiced = sumQtyByItem(priorInvoices.flatMap((invoice) =>
      invoice.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })),
    ));
    for (const [itemId, requested] of sumQtyByItem(parsed)) {
      const orderedQty = ordered.get(itemId);
      if (orderedQty === undefined) {
        throw new HttpError(`Item ${itemId} is not on sales order ${so.number}`, 422);
      }
      const already = invoiced.get(itemId) ?? 0;
      if (requested > orderedQty - already + 0.001) {
        throw new HttpError(
          `Invoice exceeds sales order ${so.number} for item ${itemId}: ordered ${orderedQty}, already invoiced ${already}, requested ${requested}`,
          422,
        );
      }
    }
  }
  const rates = await itemGstMap(parsed.map((l) => l.itemId), tx);
  // Round 6: HSN and unit as printed today, so a later item-master edit does not rewrite the invoice.
  const masters = await tx.item.findMany({
    where: { id: { in: [...new Set(parsed.map((l) => l.itemId))] } },
    select: { id: true, hsnCode: true, uom: { select: { code: true } } },
  });
  const masterById = new Map(masters.map((m) => [m.id, m]));
  // A line without its own discount % takes its sales order line's (the dispatch line's order line, else the item's first).
  const orderLineDiscount = (index: number, itemId: number): number => {
    if (!order) return 0;
    const soLineId = dispatch?.soLineIds[index] ?? null;
    const soLine = (soLineId ? order.lines.find((s) => s.id === soLineId) : undefined) ?? order.lines.find((s) => s.itemId === itemId);
    return soLine ? Number(soLine.discountPct) : 0;
  };
  const ls: NewInvoiceLine[] = parsed.map((l, index) => {
    const dispatchLineId = dispatch?.lineIds[index] ?? null;
    const discountPct = l.discountPct ?? orderLineDiscount(index, l.itemId);
    const master = masterById.get(l.itemId);
    return {
      itemId: l.itemId,
      description: l.description,
      qty: r3(l.qty),
      rate: r2(l.rate),
      gstRate: resolveGstRate(l.rawGst, l.itemId, rates),
      discountPct,
      amount: lineAmount(r3(l.qty), r2(l.rate), discountPct),
      hsnCode: master?.hsnCode?.trim() || null,
      uom: master?.uom?.code ?? null,
      ...(dispatchLineId ? { dispatchLineId } : {}),
    };
  });

  // Header discount: the body's; an invoice against a discounted order without one bills its share
  // of the order's discount (by goods value), never more than the order has left.
  let discount = input.discount;
  if (!input.discountGiven && order && Number(order.discount) > 0) {
    const orderGoods = order.lines.reduce((s, l) => s + Number(l.amount), 0);
    const billed = ls.reduce((s, l) => s + l.amount, 0);
    const left = Math.max(0, Number(order.discount) - orderInvoices.reduce((s, i) => s + Number(i.discount), 0));
    discount = orderGoods > 0 ? r2(Math.min(left, (Number(order.discount) * billed) / orderGoods)) : 0;
  }
  // Freight / packing: the body's; against an order, its charges ride on the order's first invoice only.
  const charges = chargeColumns(
    pricing,
    order ? (orderInvoices.length === 0 ? order : { freight: 0, packing: 0, freightGstRate: order.freightGstRate, packingGstRate: order.packingGstRate }) : null,
  );
  // Ship to: the body's (validated), else the challan's, else the order's — when it is this customer's.
  const carried = dispatch?.shipToAddressId ?? order?.shipToAddressId ?? null;
  const shipTo = pricing.shipToAddressId !== undefined
    ? await resolveShipTo(tx, partyId, pricing.shipToAddressId, carried)
    : await carriedShipTo(tx, partyId, carried);
  // Place of supply and supply type: explicit, else the ship-to's state / the customer's; type from Party.gstRegType.
  const explicitPos = extras.placeOfSupplyStateCode ?? null;
  const supply = await resolveSupply(partyId, {
    supplyType: extras.supplyType ?? null,
    posStateCode: explicitPos ?? (isExportSupply(extras.supplyType) ? EXPORT_POS : shipTo?.stateCode ?? null),
  }, tx);
  if (isLutSupply(supply.supplyType) && !extras.lutNumber) {
    throw new HttpError("LUT / bond no.: a zero-rated supply without payment of IGST (SEZ / export under LUT) needs the LUT or bond number", 422);
  }
  const posStateCode = !explicitPos && isExportSupply(supply.supplyType) ? EXPORT_POS : supply.posStateCode;
  const t = computeDocTotals(ls.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), supply.mode, discount, charges);
  if (extras.roundToNearest) roundOff = nearestRupeeRoundOff(t.total);
  const total = r2(t.total + roundOff);
  if (total < 0) throw new HttpError("Invoice total cannot be negative after round-off", 422);
  // Round 6: a direct invoice (no sales order whose confirmation checked it) passes the credit-limit gate.
  // Goods that already left (a dispatch or a delivery challan) are billed regardless: refusing the bill
  // would only keep the receivable off the books.
  const credit = salesOrderId || dispatch || opts.goodsDelivered
    ? null
    : await directInvoiceCreditGate(tx, partyId, total, extras.creditOverrideReason, user);
  const terms = await termsFor(tx, pricing.terms, "invoiceTerms");
  const number = await allocateDocNumber("INV", tx, {
    manual: body.number, role: user.role,
    exists: async (n) => !!(await tx.salesInvoice.findUnique({ where: { number: n }, select: { id: true } })),
  });
  // Default the due date from the customer's credit days when not supplied.
  const explicitDue = optionalDate(body.dueDate);
  const creditDays = party.creditDays && party.creditDays > 0 ? party.creditDays : 0;
  const dueDate = explicitDue ?? (creditDays > 0 ? new Date(date.getTime() + creditDays * 86_400_000) : null);
  // Round 3 · B5 salesGates: salespersonId / customerPoNo from the body, else the sales order / customer.
  const salesHeader = await invoiceHeaderDefaults(tx, body, partyId, salesOrderId);
  const created = await tx.salesInvoice.create({
    data: {
      number,
      date,
      dueDate,
      partyId,
      salesOrderId,
      ...salesHeader,
      ...(dispatch ? { dispatchId: dispatch.id } : {}),
      transactionId: transactionLink?.transactionId ?? null,
      jobcardId: transactionLink?.jobcardId ?? null,
      billToShiftId: transactionLink?.billToShiftId ?? null,
      status: "DRAFT",
      subtotal: t.subtotal,
      cgst: t.cgst,
      sgst: t.sgst,
      igst: t.igst,
      discount: t.discount,
      ...charges,
      roundOff,
      total,
      notes: optionalStr(body.notes),
      terms,
      shipToAddressId: shipTo?.id ?? null,
      placeOfSupplyStateCode: posStateCode,
      supplyType: supply.supplyType,
      lutNumber: isLutSupply(supply.supplyType) ? extras.lutNumber ?? null : null,
      lines: { create: ls },
    },
  });
  await audit(
    user.email, "CREATE", "SalesInvoice", created.id, tx,
    dispatch
      ? {
          userId: user.id,
          details: {
            dispatchId: dispatch.id,
            dispatchNumber: dispatch.number,
            lines: ls.filter((l) => l.dispatchLineId).map((l) => ({ dispatchLineId: l.dispatchLineId, itemId: l.itemId, qty: l.qty })),
          },
        }
      : undefined,
  );
  if (credit?.override) await recordInvoiceCreditOverride(tx, created, credit, user);
  return { id: created.id, number: created.number };
}

/** Refusal when a dispatch challan's goods were shipped against an invoice (invoice-first): they are billed there. */
async function shippedAgainstInvoiceError(
  db: DbClient,
  dc: { id: number; number: string; invoiceId: number | null },
  exceptInvoiceId?: number,
): Promise<string | null> {
  if (!dc.invoiceId || dc.invoiceId === exceptInvoiceId) return null;
  const inv = await db.salesInvoice.findUnique({ where: { id: dc.invoiceId }, select: { number: true, status: true, dispatchId: true } });
  if (!inv || inv.status === "CANCELLED" || inv.dispatchId === dc.id) return null;
  return `Dispatch challan ${dc.number} was shipped against invoice ${inv.number} — its goods are billed there`;
}

/** The dispatch-path rules of createInvoiceTx; returns the challan and each line's dispatch line. */
async function assertDispatchBillable(
  tx: Tx,
  input: InvoiceInput,
  salesOrderId: number | null,
  transactionLink: TransactionLink,
): Promise<DispatchBillingLink> {
  const dc = await tx.dispatchChallan.findUnique({
    where: { id: input.dispatchId ?? 0 },
    select: {
      id: true, number: true, status: true, partyId: true, salesOrderId: true, invoiceId: true, transactionId: true, jobcardId: true,
      shipToAddressId: true,
      lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, invoicedQty: true, salesOrderLineId: true, item: { select: { code: true } } } },
    },
  });
  if (!dc) throw new HttpError("Dispatch challan not found", 404);
  if (!isBillableStatus(dc.status)) {
    throw new HttpError(`Dispatch challan ${dc.number} is ${dc.status} — only a dispatched or delivered challan can be invoiced`, 409);
  }
  // A jobwork challan is billed only under its own transaction and jobcard (the Bill To party and the
  // jobcard billing cap apply); an ordinary challan never carries a jobwork link.
  if (dc.transactionId && !transactionLink) {
    throw new HttpError(`Dispatch challan ${dc.number} is a jobwork challan — bill it with its jobwork transaction and jobcard`, 422);
  }
  if (transactionLink && !dc.transactionId) {
    throw new HttpError(`Dispatch challan ${dc.number} is not a jobwork challan — bill it without the jobwork link`, 422);
  }
  const sameJob = Boolean(transactionLink && dc.transactionId && dc.transactionId === transactionLink.transactionId);
  if (dc.partyId !== input.partyId && !sameJob) {
    throw new HttpError(`Dispatch challan ${dc.number} was sent to another customer`, 422);
  }
  if (transactionLink && dc.transactionId && dc.transactionId !== transactionLink.transactionId) {
    throw new HttpError(`Dispatch challan ${dc.number} belongs to another jobwork transaction`, 422);
  }
  if (transactionLink && dc.jobcardId && dc.jobcardId !== transactionLink.jobcardId) {
    throw new HttpError(`Dispatch challan ${dc.number} was shipped for another jobcard`, 422);
  }
  const shipped = await shippedAgainstInvoiceError(tx, dc);
  if (shipped) throw new HttpError(shipped, 409);
  let soId = salesOrderId;
  if (dc.salesOrderId) {
    if (soId && soId !== dc.salesOrderId) throw new HttpError(`Dispatch challan ${dc.number} was shipped against another sales order`, 422);
    soId = dc.salesOrderId;
  } else if (soId) {
    throw new HttpError(`Dispatch challan ${dc.number} is not against a sales order — leave the sales order empty`, 422);
  }

  const items = await tx.item.findMany({
    where: { id: { in: [...new Set(input.lines.map((l) => l.itemId))] } },
    select: { id: true, code: true, type: true },
  });
  const itemById = new Map(items.map((i) => [i.id, i]));
  const lineIds = input.lines.map((l, index) => {
    const label = `Line ${index + 1}`;
    if (l.dispatchLineId) {
      const dl = dc.lines.find((x) => x.id === l.dispatchLineId);
      if (!dl) throw new HttpError(`${label}: dispatch line ${l.dispatchLineId} is not on ${dc.number}`, 422);
      if (dl.itemId !== l.itemId) throw new HttpError(`${label}: the item does not match dispatch line ${dl.id} (${dl.item.code})`, 422);
      return dl.id;
    }
    const item = itemById.get(l.itemId);
    if (item?.type === "SERVICE") return null; // freight / installation billed with the goods
    const candidates = dc.lines.filter((x) => x.itemId === l.itemId);
    if (candidates.length === 1) return candidates[0].id;
    const code = item?.code ?? `item ${l.itemId}`;
    if (!candidates.length) throw new HttpError(`${label}: ${code} is not on dispatch challan ${dc.number}`, 422);
    throw new HttpError(`${label}: ${dc.number} has several ${code} lines — pick the dispatch line`, 422);
  });
  const requested = new Map<number, number>();
  input.lines.forEach((l, index) => {
    const id = lineIds[index];
    if (id) addTo(requested, id, l.qty);
  });
  if (!requested.size) throw new HttpError(`Bill at least one dispatched line of ${dc.number}`, 422);
  for (const [id, qty] of requested) {
    const dl = dc.lines.find((x) => x.id === id);
    if (!dl) continue;
    const shippedQty = r3(n(dl.qty));
    const already = r3(n(dl.invoicedQty));
    if (qty > shippedQty - already + EPS) {
      throw new HttpError(
        `Invoice exceeds dispatch challan ${dc.number} for ${dl.item.code}: shipped ${shippedQty}, already invoiced ${already}, requested ${qty}`,
        422,
      );
    }
  }
  const soLineIds = lineIds.map((id) => (id ? dc.lines.find((x) => x.id === id)?.salesOrderLineId ?? null : null));
  return { id: dc.id, number: dc.number, salesOrderId: soId, lineIds, soLineIds, shipToAddressId: dc.shipToAddressId };
}

/* ═════════════════════════ invoice issue ═════════════════════════ */

type IssuedLine = { itemId: number; qty: unknown; dispatchLineId: number | null };

/**
 * Claims DispatchLine.invoicedQty for the lines an invoice bills (guarded increment: 409 when the
 * line is already invoiced past what this invoice needs), re-checks the challan, and links it to
 * its first invoice. Returns the audit details and the challans' sales orders (null: not dispatch-billed).
 */
async function claimDispatchLines(
  tx: Tx,
  inv: { id: number; number: string; dispatchId: number | null; lines: IssuedLine[] },
): Promise<{ details: Record<string, unknown>; salesOrderIds: number[] } | null> {
  const perLine = new Map<number, number>();
  for (const l of inv.lines) if (l.dispatchLineId) addTo(perLine, l.dispatchLineId, n(l.qty));
  if (!inv.dispatchId && !perLine.size) return null;
  const dispatchLines = perLine.size
    ? await tx.dispatchLine.findMany({
        where: { id: { in: [...perLine.keys()] } },
        select: { id: true, challanId: true, qty: true, item: { select: { code: true } } },
      })
    : [];
  const challanIds = new Set(dispatchLines.map((d) => d.challanId));
  if (inv.dispatchId) challanIds.add(inv.dispatchId);
  const challans = await tx.dispatchChallan.findMany({
    where: { id: { in: [...challanIds] } },
    select: { id: true, number: true, status: true, invoiceId: true, salesOrderId: true },
  });
  for (const c of challans) {
    if (!isBillableStatus(c.status)) {
      throw new HttpError(`Dispatch challan ${c.number} is ${c.status} — invoice ${inv.number} can no longer bill it`, 409);
    }
    const shipped = await shippedAgainstInvoiceError(tx, c, inv.id);
    if (shipped) throw new HttpError(shipped, 409);
  }
  const claimed: { dispatchLineId: number; qty: number }[] = [];
  for (const [lineId, bill] of perLine) {
    const dl = dispatchLines.find((d) => d.id === lineId);
    const challan = dl ? challans.find((c) => c.id === dl.challanId) : undefined;
    if (!dl || !challan) throw new HttpError(`A dispatch line billed on ${inv.number} no longer exists — recreate the invoice`, 409);
    const ceiling = r3(n(dl.qty) - bill + EPS);
    const res = await tx.dispatchLine.updateMany({
      where: { id: dl.id, invoicedQty: { lte: ceiling } },
      data: { invoicedQty: { increment: bill } },
    });
    if (res.count !== 1) {
      const fresh = await tx.dispatchLine.findUnique({ where: { id: dl.id }, select: { invoicedQty: true } });
      throw new HttpError(
        `Dispatch challan ${challan.number}: ${dl.item.code} is already invoiced ${r3(n(fresh?.invoicedQty))} of ${r3(n(dl.qty))} shipped, `
          + `so invoice ${inv.number} cannot bill ${bill} more — another invoice billed it first; refresh and try again`,
        409,
      );
    }
    claimed.push({ dispatchLineId: dl.id, qty: bill });
  }
  if (inv.dispatchId) {
    await tx.dispatchChallan.updateMany({ where: { id: inv.dispatchId, invoiceId: null }, data: { invoiceId: inv.id } });
  }
  const main = challans.find((c) => c.id === inv.dispatchId);
  return {
    details: { dispatchId: inv.dispatchId, dispatchNumber: main?.number ?? null, invoicedLines: claimed },
    salesOrderIds: challans.map((c) => c.salesOrderId).filter((id): id is number => typeof id === "number"),
  };
}

/** POST /invoices/:id/issue. */
export async function issueInvoice(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const inv = await assertInvoiceBillToCurrent(tx, id);
    if (inv.status !== "DRAFT") throw new HttpError("Only draft invoices can be issued", 409);
    if (inv.transactionId || inv.jobcardId) {
      // Creation-time checks are not enough: re-check the exact links and
      // cumulative quantity against the latest rows before final billing.
      await resolveInvoiceTransactionLink(tx, {
        transactionId: inv.transactionId,
        jobcardId: inv.jobcardId,
        inwardMovementId: inv.jobcard?.inwardMovementId,
        partyId: inv.partyId,
        lines: inv.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })),
        excludeInvoiceId: inv.id,
      });
    }
    const claim = await tx.salesInvoice.updateMany({
      where: { id, status: "DRAFT" },
      data: { status: "ISSUED" },
    });
    if (claim.count !== 1) throw new HttpError("Invoice was already issued or modified", 409);
    // Round 3 · B9b: an invoice raised from a dispatch challan claims what it bills on the challan lines.
    const billed = await claimDispatchLines(tx, inv);
    await autoJournalInvoice(
      {
        number: inv.number,
        date: dateOf(inv.date),
        subtotal: Number(inv.subtotal),
        discount: Number(inv.discount),
        // Round 6: freight / packing post to 4150 Freight & Packing Recovered.
        freight: Number(inv.freight),
        packing: Number(inv.packing),
        roundOff: Number(inv.roundOff),
        cgst: Number(inv.cgst),
        sgst: Number(inv.sgst),
        igst: Number(inv.igst),
        total: Number(inv.total),
      },
      tx,
    );
    // The completion rule (B9a): an order fully dispatched and now fully invoiced is COMPLETED.
    const orders = new Set<number>(billed?.salesOrderIds ?? []);
    if (inv.salesOrderId) orders.add(inv.salesOrderId);
    const viaChallans = await tx.deliveryChallan.findMany({
      where: { invoiceId: inv.id, salesOrderId: { not: null }, status: { not: "CANCELLED" } },
      select: { salesOrderId: true },
    });
    for (const dc of viaChallans) if (dc.salesOrderId) orders.add(dc.salesOrderId);
    for (const soId of orders) await recomputeSalesOrderStatus(tx, soId);
    await audit(user.email, "ISSUE", "SalesInvoice", id, tx, billed ? { userId: user.id, details: billed.details } : undefined);
  });
  return ok({ id });
}

/* ═════════════════════════ what a dispatch challan still has to bill ═════════════════════════ */

const challanSelect = {
  id: true, number: true, date: true, status: true, partyId: true, salesOrderId: true, invoiceId: true,
  transactionId: true, jobcardId: true,
  party: { select: { name: true } },
  salesOrder: { select: { number: true } },
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true, itemId: true, qty: true, invoicedQty: true, salesOrderLineId: true,
      item: { select: { code: true, name: true, type: true, saleRate: true, gstRate: true, uom: { select: { code: true } } } },
    },
  },
} satisfies Prisma.DispatchChallanSelect;
type ChallanRow = Prisma.DispatchChallanGetPayload<{ select: typeof challanSelect }>;

export type DispatchBillingLine = {
  dispatchLineId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string;
  /** Shipped on the challan line. */
  shipped: number;
  /** Claimed by issued invoices raised from the challan (DispatchLine.invoicedQty). */
  invoiced: number;
  /**
   * On draft invoices, not issued yet: drafts raised from the challan plus what the order's own draft
   * invoices (not tied to a delivery) cover, FIFO after the issued ones.
   */
  onDrafts: number;
  /** Covered by the sales order's own issued invoices that bill no delivery (FIFO over the order's challans). */
  billedOnOrder: number;
  /** Nothing bills it yet. */
  unbilled: number;
  rate: number;
  gstRate: number;
  /** Round 6: the sales order line's discount % (0 when billed at the item rate). */
  discountPct: number;
  rateFrom: "SALES_ORDER" | "ITEM";
  unbilledValue: number;
};

export type DispatchBillingPreview = {
  id: number;
  number: string;
  date: Date;
  status: string;
  partyId: number;
  partyName: string;
  salesOrderId: number | null;
  salesOrderNumber: string | null;
  transactionId: number | null;
  jobcardId: number | null;
  /** Null when the challan can be billed from here, else why not. */
  blocked: string | null;
  lines: DispatchBillingLine[];
  drafts: { id: number; number: string }[];
  invoices: { id: number; number: string; status: string }[];
  unbilledQty: number;
  unbilledValue: number;
};

/**
 * Per dispatch line: shipped, invoiced (claims), on drafts, covered by the order's own invoices and
 * what is left. The order's free invoicing (its non-cancelled invoices that are not raised from a
 * challan, less what challans shipped against them) is allocated FIFO (date, id) over every
 * dispatched challan of the order, so `targets` that share an order agree with each other.
 * Queries run one after another (safe inside a transaction).
 */
async function computeBilling(db: DbClient, targets: ChallanRow[]): Promise<DispatchBillingPreview[]> {
  if (!targets.length) return [];
  const soIds = [...new Set(targets.map((c) => c.salesOrderId).filter((id): id is number => typeof id === "number"))];
  const siblings = soIds.length
    ? await db.dispatchChallan.findMany({
        where: { salesOrderId: { in: soIds }, status: { in: [...BILLABLE_DISPATCH_STATUSES] }, id: { notIn: targets.map((c) => c.id) } },
        select: challanSelect,
      })
    : [];
  const all = [...targets, ...siblings];

  // Invoice-first challans (shipped against an invoice that is not raised from them) are billed there.
  const linkedIds = [...new Set(all.map((c) => c.invoiceId).filter((id): id is number => typeof id === "number"))];
  const linked = linkedIds.length
    ? await db.salesInvoice.findMany({ where: { id: { in: linkedIds } }, select: { id: true, number: true, status: true, dispatchId: true } })
    : [];
  const linkedById = new Map(linked.map((i) => [i.id, i]));
  const shippedAgainst = (c: ChallanRow) => {
    const inv = c.invoiceId ? linkedById.get(c.invoiceId) : undefined;
    return inv && inv.status !== "CANCELLED" && inv.dispatchId !== c.id ? inv : null;
  };

  const lineIds = all.flatMap((c) => c.lines.map((l) => l.id));
  const draftLines = lineIds.length
    ? await db.salesInvoiceLine.findMany({
        where: { dispatchLineId: { in: lineIds }, invoice: { status: "DRAFT" } },
        select: { dispatchLineId: true, qty: true, invoice: { select: { id: true, number: true } } },
      })
    : [];
  const onDrafts = new Map<number, number>();
  const draftsByLine = new Map<number, Map<number, string>>();
  for (const l of draftLines) {
    if (!l.dispatchLineId) continue;
    addTo(onDrafts, l.dispatchLineId, n(l.qty));
    const m = draftsByLine.get(l.dispatchLineId) ?? new Map<number, string>();
    m.set(l.invoice.id, l.invoice.number);
    draftsByLine.set(l.dispatchLineId, m);
  }
  const fromChallan = await db.salesInvoice.findMany({
    where: { dispatchId: { in: targets.map((c) => c.id) }, status: { notIn: ["DRAFT", "CANCELLED"] } },
    orderBy: { id: "asc" },
    select: { id: true, number: true, status: true, dispatchId: true },
  });

  // Rates and the order's free invoicing.
  const soLines = soIds.length
    ? await db.salesOrderLine.findMany({ where: { salesOrderId: { in: soIds } }, orderBy: { id: "asc" }, select: { id: true, salesOrderId: true, itemId: true, rate: true, gstRate: true, discountPct: true } })
    : [];
  // soId → itemId → qty the order's own invoices bill that nothing delivered yet: issued ones (`free`)
  // and drafts (`freeDraft`, shown as "on drafts" — a draft is not billed yet, but it will bill them).
  const free = new Map<number, Map<number, number>>();
  const freeDraft = new Map<number, Map<number, number>>();
  const orderDrafts = new Map<number, { id: number; number: string; items: Set<number> }[]>(); // soId → draft invoices
  if (soIds.length) {
    const soInvoices = await db.salesInvoice.findMany({
      where: { salesOrderId: { in: soIds }, status: { not: "CANCELLED" }, dispatchId: null },
      orderBy: { id: "asc" },
      select: { id: true, number: true, status: true, salesOrderId: true },
    });
    // Goods of each invoice less what was delivered against it: dispatch challans shipped against it,
    // delivery challans billed into it (kept goods) and issued service spares (the one rule, lib/fulfilment).
    const undelivered = soInvoices.length ? await undeliveredInvoiceQty(soInvoices.map((i) => i.id), db) : new Map<number, Map<number, number>>();
    for (const inv of soInvoices) {
      const items = inv.salesOrderId ? undelivered.get(inv.id) : undefined;
      if (!inv.salesOrderId || !items) continue;
      const target = inv.status === "DRAFT" ? freeDraft : free;
      const bucket = target.get(inv.salesOrderId) ?? new Map<number, number>();
      const covers = new Set<number>();
      for (const [itemId, qty] of items) {
        if (qty <= EPS) continue;
        addTo(bucket, itemId, qty);
        covers.add(itemId);
      }
      target.set(inv.salesOrderId, bucket);
      if (inv.status === "DRAFT" && covers.size) {
        orderDrafts.set(inv.salesOrderId, [...(orderDrafts.get(inv.salesOrderId) ?? []), { id: inv.id, number: inv.number, items: covers }]);
      }
    }
  }

  // FIFO of the free invoicing over the order's challans: issued invoices first, then drafts.
  const billedOnOrder = new Map<number, number>(); // dispatchLineId → qty covered by issued order invoices
  const onOrderDrafts = new Map<number, number>(); // dispatchLineId → qty covered by draft order invoices
  const available = (l: ChallanRow["lines"][number]) => Math.max(0, r3(n(l.qty) - n(l.invoicedQty) - (onDrafts.get(l.id) ?? 0)));
  const fifo = [...all]
    .filter((c) => c.salesOrderId && isBillableStatus(c.status) && !shippedAgainst(c))
    .sort((a, b) => a.date.getTime() - b.date.getTime() || a.id - b.id);
  const allocate = (source: Map<number, Map<number, number>>, into: Map<number, number>) => {
    for (const c of fifo) {
      const bucket = c.salesOrderId ? source.get(c.salesOrderId) : undefined;
      if (!bucket) continue;
      for (const l of c.lines) {
        const left = bucket.get(l.itemId) ?? 0;
        if (left <= EPS) continue;
        const room = r3(available(l) - (billedOnOrder.get(l.id) ?? 0) - (onOrderDrafts.get(l.id) ?? 0));
        const take = r3(Math.min(left, room));
        if (take <= EPS) continue;
        addTo(into, l.id, take);
        bucket.set(l.itemId, r3(left - take));
      }
    }
  };
  allocate(free, billedOnOrder);
  allocate(freeDraft, onOrderDrafts);

  return targets.map((c) => {
    const against = shippedAgainst(c);
    const blocked = !isBillableStatus(c.status)
      ? `Dispatch challan ${c.number} is ${c.status} — only a dispatched or delivered challan can be invoiced`
      : against
        ? `Dispatch challan ${c.number} was shipped against invoice ${against.number} — its goods are billed there`
        : null;
    const drafts = new Map<number, string>();
    const lines: DispatchBillingLine[] = c.lines
      .filter((l) => l.item.type !== "SERVICE")
      .map((l): DispatchBillingLine => {
        for (const [id, number] of draftsByLine.get(l.id) ?? []) drafts.set(id, number);
        const soLine = c.salesOrderId
          ? soLines.find((s) => s.id === l.salesOrderLineId && s.salesOrderId === c.salesOrderId)
            ?? soLines.find((s) => s.salesOrderId === c.salesOrderId && s.itemId === l.itemId)
          : undefined;
        const shipped = r3(n(l.qty));
        const invoiced = r3(n(l.invoicedQty));
        const orderDraft = against ? 0 : r3(onOrderDrafts.get(l.id) ?? 0);
        if (orderDraft > EPS && c.salesOrderId) {
          for (const d of orderDrafts.get(c.salesOrderId) ?? []) if (d.items.has(l.itemId)) drafts.set(d.id, d.number);
        }
        const drafted = r3((onDrafts.get(l.id) ?? 0) + orderDraft);
        const onOrder = against ? 0 : r3(billedOnOrder.get(l.id) ?? 0);
        const unbilled = against ? 0 : Math.max(0, r3(available(l) - onOrder - orderDraft));
        const rate = r2(soLine ? n(soLine.rate) : n(l.item.saleRate));
        const discountPct = soLine ? n(soLine.discountPct) : 0;
        return {
          dispatchLineId: l.id,
          itemId: l.itemId,
          itemCode: l.item.code,
          itemName: l.item.name,
          uom: l.item.uom?.code ?? "",
          shipped,
          invoiced,
          onDrafts: drafted,
          billedOnOrder: onOrder,
          unbilled,
          rate,
          gstRate: soLine ? n(soLine.gstRate) : n(l.item.gstRate),
          discountPct,
          rateFrom: soLine ? "SALES_ORDER" : "ITEM",
          unbilledValue: lineAmount(unbilled, rate, discountPct),
        };
      });
    return {
      id: c.id,
      number: c.number,
      date: c.date,
      status: c.status,
      partyId: c.partyId,
      partyName: c.party.name,
      salesOrderId: c.salesOrderId,
      salesOrderNumber: c.salesOrder?.number ?? null,
      transactionId: c.transactionId,
      jobcardId: c.jobcardId,
      blocked,
      lines,
      drafts: [...drafts].map(([id, number]) => ({ id, number })),
      invoices: fromChallan.filter((i) => i.dispatchId === c.id).map((i) => ({ id: i.id, number: i.number, status: i.status })),
      unbilledQty: r3(lines.reduce((s, l) => s + l.unbilled, 0)),
      unbilledValue: r2(lines.reduce((s, l) => s + l.unbilledValue, 0)),
    };
  });
}

/** A dispatch challan's billing position (null: no such challan). */
export async function dispatchBillingPreview(id: number, db: DbClient = prisma): Promise<DispatchBillingPreview | null> {
  const dc = await db.dispatchChallan.findUnique({ where: { id }, select: challanSelect });
  if (!dc) return null;
  return (await computeBilling(db, [dc]))[0] ?? null;
}

/** Per item, what a sales order can still be invoiced for: ordered − every non-cancelled invoice (drafts too). */
async function salesOrderRoom(db: DbClient, soId: number): Promise<Map<number, number>> {
  const so = await db.salesOrder.findUnique({ where: { id: soId }, select: { lines: { select: { itemId: true, qty: true } } } });
  const room = new Map<number, number>();
  for (const l of so?.lines ?? []) addTo(room, l.itemId, n(l.qty));
  const lines = await db.salesInvoiceLine.findMany({
    where: { invoice: { salesOrderId: soId, status: { not: "CANCELLED" } } },
    select: { itemId: true, qty: true },
  });
  for (const l of lines) if (room.has(l.itemId)) addTo(room, l.itemId, -n(l.qty));
  return room;
}

export type DispatchInvoiceDraftLine = {
  dispatchLineId: number;
  itemId: number;
  itemCode: string;
  description: string;
  uom: string;
  qty: number;
  rate: number;
  gstRate: number;
  discountPct: number;
};

export type DispatchInvoiceDraft = {
  preview: DispatchBillingPreview;
  /** What an invoice from the challan bills by default: unbilled, capped by the order's room. */
  lines: DispatchInvoiceDraftLine[];
  /** Why there is nothing to bill (blocked, already billed, on a draft), else null. */
  notice: string | null;
};

function nothingLeft(p: DispatchBillingPreview): string {
  if (p.drafts.length) {
    return `Nothing left to bill on ${p.number} — draft invoice ${p.drafts.map((d) => d.number).join(", ")} already bills it; review and issue that draft`;
  }
  if (p.lines.some((l) => l.billedOnOrder > EPS) && p.salesOrderNumber) {
    return `Nothing left to bill on ${p.number} — sales order ${p.salesOrderNumber} is already invoiced for these goods`;
  }
  if (!p.lines.length) return `${p.number} has no goods lines to bill`;
  return `Everything on ${p.number} is already invoiced`;
}

/** The default invoice for a dispatch challan (null: no such challan). */
export async function dispatchInvoiceDraft(id: number, db: DbClient = prisma): Promise<DispatchInvoiceDraft | null> {
  const preview = await dispatchBillingPreview(id, db);
  if (!preview) return null;
  if (preview.blocked) return { preview, lines: [], notice: preview.blocked };
  const room = preview.salesOrderId ? await salesOrderRoom(db, preview.salesOrderId) : null;
  const lines: DispatchInvoiceDraftLine[] = [];
  let capped = false;
  for (const l of preview.lines) {
    let qty = l.unbilled;
    if (room) {
      const left = Math.max(0, room.get(l.itemId) ?? 0);
      if (qty > left + EPS) capped = true;
      qty = Math.min(qty, left);
      room.set(l.itemId, r3(left - qty));
    }
    qty = r3(qty);
    if (qty > EPS) {
      lines.push({ dispatchLineId: l.dispatchLineId, itemId: l.itemId, itemCode: l.itemCode, description: l.itemName, uom: l.uom, qty, rate: l.rate, gstRate: l.gstRate, discountPct: l.discountPct });
    }
  }
  const notice = lines.length
    ? null
    : capped && preview.salesOrderNumber
      ? `Nothing left to bill on ${preview.number} — sales order ${preview.salesOrderNumber} is already fully invoiced`
      : nothingLeft(preview);
  return { preview, lines, notice };
}

const createFromDispatchSchema = z.object({
  date: z.union([z.string().max(30), z.null()]).optional(),
  dueDate: z.union([z.string().max(30), z.null()]).optional(),
  notes: z.union([z.string().max(2000), z.null()]).optional(),
});

/** POST /dispatch/:id/create-invoice: a DRAFT invoice for everything the challan has left to bill. */
export async function createInvoiceFromDispatch(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "invoices", "write")) return bad(`Your role (${user.role}) cannot create invoices`, 403);
  const parsed = createFromDispatchSchema.safeParse(body ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return bad(first ? `${first.path.join(".") || "body"}: ${first.message}` : "Invalid request", 422);
  }
  const draft = await dispatchInvoiceDraft(id);
  if (!draft) return bad("Dispatch challan not found", 404);
  const p = draft.preview;
  if (p.blocked) return bad(p.blocked, 409);
  if (!draft.lines.length) return bad(draft.notice ?? `Everything on ${p.number} is already invoiced`, 409);
  // A jobwork challan bills the transaction's Bill To party with the job links (the invoice rules check them).
  let partyId = p.partyId;
  let link: Record<string, number> = {};
  if (p.transactionId && p.jobcardId) {
    const tr = await prisma.jobworkTransaction.findUnique({ where: { id: p.transactionId }, select: { billToPartyId: true } });
    partyId = tr?.billToPartyId ?? p.partyId;
    link = { transactionId: p.transactionId, jobcardId: p.jobcardId };
  }
  const date = parsed.data.date?.trim() || todayISO();
  // createDoc keeps every invoice entry rule (books lock, etc.) in one place.
  const { createDoc } = await import("./documents");
  const res = await createDoc("invoices", {
    partyId,
    date,
    ...(parsed.data.dueDate?.trim() ? { dueDate: parsed.data.dueDate.trim() } : {}),
    ...(p.salesOrderId ? { salesOrderId: p.salesOrderId } : {}),
    ...link,
    dispatchId: p.id,
    notes: parsed.data.notes?.trim() || `Against dispatch challan ${p.number}`,
    lines: draft.lines.map((l) => ({
      itemId: l.itemId, description: l.description, qty: l.qty, rate: l.rate, gstRate: l.gstRate, discountPct: l.discountPct, dispatchLineId: l.dispatchLineId,
    })),
  }, user);
  if (!res.ok) return res;
  const data = (await res.json().catch(() => ({}))) as { id?: unknown };
  const invoiceId = Number(data.id);
  return ok({ id: invoiceId, invoiceId, dispatchId: p.id });
}

/**
 * POST /dispatch against an invoice raised from a dispatch challan: its goods already shipped on
 * that challan, so a second shipment against the invoice is refused (null: not such an invoice).
 */
export async function dispatchAgainstBilledDispatchError(body: Record<string, unknown>, db: DbClient = prisma): Promise<string | null> {
  const invoiceId = posInt(body.invoiceId);
  if (!invoiceId) return null;
  const inv = await db.salesInvoice.findUnique({ where: { id: invoiceId }, select: { number: true, dispatchId: true } });
  if (!inv?.dispatchId) return null;
  const dc = await db.dispatchChallan.findUnique({ where: { id: inv.dispatchId }, select: { number: true } });
  return `Invoice ${inv.number} was raised from dispatch challan ${dc?.number ?? `#${inv.dispatchId}`} — its goods have already shipped`;
}

/** Purposes whose challans count on their sales order when issued (B9a, fulfilment.ts SO_QTY_PURPOSES). */
const ORDER_COUNTED_DC_PURPOSES = ["APPROVAL", "SAMPLE"];

/**
 * The sales order a delivery-challan bill belongs to (null: an unlinked invoice, as before round 3).
 * An APPROVAL / SAMPLE challan that counted on its order when it was issued — B9a's challanSoQtyOnIssueTx
 * writes the "DLC_QTY_OUT <challan no>" mark on the order — delivered order goods, so its invoice is
 * raised against that order: the order's invoice cap applies to it, and the order's own invoicing
 * (invoice prefill, one-click dispatch billing, closed-order rule, credit exposure) counts it instead of
 * billing the same goods a second time. Only when the order can be invoiced, belongs to the challan's
 * customer and carries every billed item (an invoice has one order; a challan that also bills other
 * goods keeps the unlinked invoice).
 */
export async function deliveryChallanBillOrderId(
  db: DbClient,
  dc: { number: string; purpose: string; partyId: number; salesOrderId: number | null },
  itemIds: number[],
): Promise<number | null> {
  if (!dc.salesOrderId || !ORDER_COUNTED_DC_PURPOSES.includes(dc.purpose) || !itemIds.length) return null;
  const counted = await db.auditLog.count({ where: { entity: "SalesOrder", entityId: dc.salesOrderId, action: `DLC_QTY_OUT ${dc.number}` } });
  if (!counted) return null;
  const so = await db.salesOrder.findUnique({ where: { id: dc.salesOrderId }, select: { partyId: true, status: true, lines: { select: { itemId: true } } } });
  if (!so || so.partyId !== dc.partyId || so.status === "DRAFT" || so.status === "CANCELLED") return null;
  const onOrder = new Set(so.lines.map((l) => l.itemId));
  return itemIds.every((id) => onOrder.has(id)) ? dc.salesOrderId : null;
}

/* ═════════════════════════ report: dispatched, not billed ═════════════════════════ */

export type DispatchUnbilledFilters = { from?: string | null; to?: string | null; partyId?: number | null };

export type DispatchUnbilledRow = DispatchBillingLine & {
  dispatchId: number;
  dispatchNumber: string;
  date: string;
  status: string;
  partyId: number;
  partyName: string;
  salesOrderId: number | null;
  salesOrderNumber: string | null;
  ageDays: number;
  draftNumbers: string;
};

export type DispatchUnbilledReport = {
  asOf: string;
  from: string | null;
  to: string | null;
  rows: DispatchUnbilledRow[];
  totals: { challans: number; lines: number; unbilledQty: number; unbilledValue: number; onDraftQty: number; oldestDays: number };
  truncated: boolean;
};

const REPORT_LIMIT = 1000;
const isoDay = (v: string | null | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);

/** Every dispatched / delivered challan line that is not billed by an issued invoice yet, oldest first. */
export async function dispatchUnbilledReport(db: DbClient = prisma, filters: DispatchUnbilledFilters = {}): Promise<DispatchUnbilledReport> {
  let from = isoDay(filters.from);
  let to = isoDay(filters.to);
  if (from && to && from > to) [from, to] = [to, from];
  const where: Prisma.DispatchChallanWhereInput = { status: { in: [...BILLABLE_DISPATCH_STATUSES] } };
  if (from || to) {
    where.date = {
      ...(from ? { gte: new Date(`${from}T00:00:00.000Z`) } : {}),
      ...(to ? { lte: new Date(`${to}T00:00:00.000Z`) } : {}),
    };
  }
  if (filters.partyId) where.partyId = filters.partyId;
  const challans = await db.dispatchChallan.findMany({ where, orderBy: [{ date: "asc" }, { id: "asc" }], take: REPORT_LIMIT + 1, select: challanSelect });
  const truncated = challans.length > REPORT_LIMIT;
  const previews = await computeBilling(db, challans.slice(0, REPORT_LIMIT));
  const today = businessDay().getTime();
  const rows: DispatchUnbilledRow[] = [];
  for (const p of previews) {
    if (p.blocked) continue;
    const ageDays = Math.max(0, Math.round((today - p.date.getTime()) / 86_400_000));
    for (const l of p.lines) {
      if (l.unbilled + l.onDrafts <= EPS) continue;
      rows.push({
        ...l,
        dispatchId: p.id,
        dispatchNumber: p.number,
        date: p.date.toISOString().slice(0, 10),
        status: p.status,
        partyId: p.partyId,
        partyName: p.partyName,
        salesOrderId: p.salesOrderId,
        salesOrderNumber: p.salesOrderNumber,
        ageDays,
        draftNumbers: l.onDrafts > EPS ? p.drafts.map((d) => d.number).join(", ") : "",
      });
    }
  }
  return {
    asOf: todayISO(),
    from,
    to,
    rows,
    totals: {
      challans: new Set(rows.map((r) => r.dispatchId)).size,
      lines: rows.length,
      unbilledQty: r3(rows.reduce((s, r) => s + r.unbilled, 0)),
      unbilledValue: r2(rows.reduce((s, r) => s + r.unbilledValue, 0)),
      onDraftQty: r3(rows.reduce((s, r) => s + r.onDrafts, 0)),
      oldestDays: rows.reduce((m, r) => Math.max(m, r.unbilled > EPS ? r.ageDays : 0), 0),
    },
    truncated,
  };
}

/** GET /reports/dispatch-unbilled?from=&to=&partyId=. */
export async function getDispatchUnbilled(params: URLSearchParams): Promise<Response> {
  const from = params.get("from") || null;
  const to = params.get("to") || null;
  if ((from && !isoDay(from)) || (to && !isoDay(to))) return bad("Dates must be YYYY-MM-DD", 422);
  const rawParty = params.get("partyId");
  const partyId = rawParty ? posInt(rawParty) : null;
  if (rawParty && !partyId) return bad("Invalid customer", 422);
  return ok(await dispatchUnbilledReport(prisma, { from, to, partyId }));
}
