import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, ok, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { businessDay, fmtMoney, todayISO } from "@/lib/format";
import { can } from "@/lib/permissions";
import { companyStateCode, computeTaxTotals, type Totals } from "@/lib/tax";
import { parseBody } from "@/lib/validation";
import { GST_STATES, stateLabel } from "@/lib/partyMaster";
import { createDoc } from "./documents";
import { sumQtyByItem } from "./helpers";
import {
  CANCEL_REASON_MIN, DEFAULT_TERMS, DEFAULT_VALIDITY_DAYS, MAX_LINES, MAX_VALIDITY_DAYS,
  actionBlocker, addDaysISO, advanceRequestedAmount, computeProformaTotals, daysBetweenISO, defaultPaymentInstructions,
  displayStatus, headerDiscountPct, invoiceLinkBroken, isInterState, isPaisaRate, isoDay, r2, r3, r4, taxZoneError,
  type ProformaAction, type ProformaState,
} from "@/components/proforma/meta";

/*
 * Proforma invoices (PI-YY-00001): a priced, GST-computed offer sent before the sale — advance
 * request, customer approval, LC paperwork. Nothing is posted: no stock, no journal, no GST.
 *
 *   DRAFT → SENT → ACCEPTED → CONVERTED (a DRAFT tax invoice through documents.ts createDoc)
 *   DRAFT / SENT / ACCEPTED → CANCELLED (reason required)
 *   EXPIRED is derived: a draft or sent proforma past its validity date (see components/proforma/meta).
 *
 * Sources: a quotation, a sales order (its un-invoiced balance), a CRM deal (its customer and
 * quotation) or blank. Header GST is lib/tax.ts computeTaxTotals over the line taxable values, the
 * same maths as the tax invoice, so a converted invoice carries exactly the proforma's totals.
 */

/** Round 6: a line's own discount % compounded with the document's header discount % (as one line discount). */
function withLineDiscount(lineDiscountPct: unknown, headerPct: number): number {
  const d = Math.min(100, Math.max(0, Number(lineDiscountPct) || 0));
  if (!d) return headerPct;
  return Math.round((100 - ((100 - d) * (100 - headerPct)) / 100) * 10000) / 10000;
}

/* ───────── input parsing ───────── */

/** undefined = not sent (keep / default), "" = cleared. */
const txt = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null ? "" : String(v).trim()))
  .refine((v) => v === undefined || v.length <= max, `must be at most ${max} characters`);
/** undefined = not sent, null = cleared, -1 = invalid. */
const idOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "invalid id");
const numOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || (typeof v === "string" && v.trim() === "") ? null : Number(v)))
  .refine((v) => v === undefined || v === null || Number.isFinite(v), "must be a number");
const boolOpt = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? undefined : v === true || v === "true" || v === "1" || v === 1 || v === "on"));

const lineSchema = z.object({
  itemId: idOpt,
  description: txt(300),
  hsnCode: txt(8),
  qty: numOpt,
  uom: txt(20),
  rate: numOpt,
  discountPct: numOpt,
  gstRate: numOpt,
});

const ADVANCE_MODES = ["NONE", "PCT", "AMOUNT"] as const;

const bodySchema = z.object({
  partyId: idOpt,
  date: txt(30),
  validUntil: txt(30),
  customerRef: txt(100),
  placeOfSupplyStateCode: idOpt,
  quotationId: idOpt,
  salesOrderId: idOpt,
  dealId: idOpt,
  advanceMode: z.union([z.enum(ADVANCE_MODES), z.literal(""), z.null()]).optional(),
  advanceRequestedPct: numOpt,
  advanceRequestedAmount: numOpt,
  roundToRupee: boolOpt,
  paymentInstructions: txt(1500),
  terms: txt(3000),
  notes: txt(2000),
  lines: z.array(z.unknown()).max(MAX_LINES, `a proforma can have at most ${MAX_LINES} lines`).optional(),
  /** Create only: mark the new proforma as sent in the same step. */
  sendNow: boolOpt,
});
type ParsedBody = z.infer<typeof bodySchema>;

const convertSchema = z.object({ date: txt(30), dueDate: txt(30) });
const reasonSchema = z.object({ reason: txt(500) });

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A date-only value (UTC midnight of the calendar day). "" → null, undefined → undefined. */
function dayOf(raw: string | undefined, label: string): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === "") return null;
  let iso = raw.slice(0, 10);
  if (!ISO_DAY.test(raw)) {
    const parsed = new Date(raw);
    iso = Number.isNaN(parsed.getTime()) ? "" : todayISO(parsed);
  }
  const d = new Date(`${iso}T00:00:00.000Z`);
  if (!iso || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso || d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2100) {
    throw new HttpError(`Enter a valid ${label}`, 422);
  }
  return d;
}
const dayFromISO = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/* ───────── shapes ───────── */

export type ProformaLineInput = {
  itemId: number | null;
  description: string;
  hsnCode: string | null;
  qty: number;
  uom: string | null;
  rate: number;
  discountPct: number;
  /** null = take the item master's GST rate. */
  gstRate: number | null;
};

type ProformaInput = {
  partyId: number;
  date: Date;
  validUntil: Date | null;
  customerRef: string | null;
  placeOfSupplyStateCode: number | null;
  advanceRequestedPct: number | null;
  advanceRequestedAmount: number | null;
  roundToRupee: boolean;
  paymentInstructions: string | null;
  terms: string | null;
  notes: string | null;
  quotationId: number | null;
  salesOrderId: number | null;
  dealId: number | null;
  lines: ProformaLineInput[];
};

function lineFromRaw(raw: unknown, index: number): ProformaLineInput | null {
  const res = lineSchema.safeParse(raw);
  if (!res.success) {
    const first = res.error.issues[0];
    throw new HttpError(`Line ${index + 1}: ${first?.path?.join(".") ?? "value"} ${first?.message ?? "is invalid"}`, 400);
  }
  const l = res.data;
  const empty = !l.itemId && !l.description && (l.qty === undefined || l.qty === null) && (l.rate === undefined || l.rate === null);
  if (empty) return null;
  return {
    itemId: l.itemId ?? null,
    description: l.description ?? "",
    hsnCode: l.hsnCode ? l.hsnCode : null,
    qty: l.qty ?? 0,
    uom: l.uom ? l.uom : null,
    rate: l.rate ?? 0,
    discountPct: l.discountPct ?? 0,
    gstRate: l.gstRate ?? null,
  };
}

function parseLines(raw: unknown[] | undefined): ProformaLineInput[] | undefined {
  if (raw === undefined) return undefined;
  const out: ProformaLineInput[] = [];
  raw.forEach((r, i) => {
    const line = lineFromRaw(r, i);
    if (line) out.push(line);
  });
  return out;
}

/** Advance requested: an explicit mode wins; otherwise whichever field was sent. */
function advanceOf(d: ParsedBody, current: { pct: number | null; amount: number | null }): { pct: number | null; amount: number | null } {
  const mode = d.advanceMode || null;
  if (mode === "NONE") return { pct: null, amount: null };
  if (mode === "PCT") {
    if (d.advanceRequestedPct === null || d.advanceRequestedPct === undefined) throw new HttpError("Enter the advance percentage", 422);
    return { pct: d.advanceRequestedPct, amount: null };
  }
  if (mode === "AMOUNT") {
    if (d.advanceRequestedAmount === null || d.advanceRequestedAmount === undefined) throw new HttpError("Enter the advance amount", 422);
    return { pct: null, amount: d.advanceRequestedAmount };
  }
  if (d.advanceRequestedPct !== undefined || d.advanceRequestedAmount !== undefined) {
    if (d.advanceRequestedPct !== undefined && d.advanceRequestedPct !== null) return { pct: d.advanceRequestedPct, amount: null };
    if (d.advanceRequestedAmount !== undefined && d.advanceRequestedAmount !== null) return { pct: null, amount: d.advanceRequestedAmount };
    return { pct: null, amount: null };
  }
  return current;
}

/* ───────── sources: quotation, sales order, deal ───────── */

type SourceIds = { quotationId: number | null; salesOrderId: number | null; dealId: number | null };

const sourceSelect = {
  deal: { id: true, number: true, name: true, stage: true, partyId: true, quotationId: true },
  quotation: {
    id: true, number: true, status: true, partyId: true, subtotal: true, discount: true,
    salesOrder: { select: { id: true, number: true, status: true } },
    lines: { orderBy: { id: "asc" }, select: { itemId: true, description: true, qty: true, rate: true, gstRate: true, amount: true, discountPct: true } },
  },
  salesOrder: {
    id: true, number: true, status: true, partyId: true, quotationId: true, subtotal: true,
    lines: { orderBy: { id: "asc" }, select: { itemId: true, description: true, qty: true, rate: true, gstRate: true, amount: true, discountPct: true } },
  },
} satisfies {
  deal: Prisma.DealSelect;
  quotation: Prisma.QuotationSelect;
  salesOrder: Prisma.SalesOrderSelect;
};

type DealSrc = Prisma.DealGetPayload<{ select: typeof sourceSelect.deal }>;
type QuotationSrc = Prisma.QuotationGetPayload<{ select: typeof sourceSelect.quotation }>;
type SalesOrderSrc = Prisma.SalesOrderGetPayload<{ select: typeof sourceSelect.salesOrder }>;

type Sources = {
  ids: SourceIds;
  partyId: number | null;
  deal: DealSrc | null;
  quotation: QuotationSrc | null;
  salesOrder: SalesOrderSrc | null;
};

const LOST_DEAL_STAGES = ["LOST", "LOST_TO_COMPETITION"];

/**
 * Load and check the source documents. A deal brings its customer and quotation; a quotation that
 * became a sales order brings that order (the invoice must then respect the order's balance).
 * `strict` (create): a lost deal, a rejected or superseded quotation or a cancelled order cannot be a source.
 */
async function resolveSources(ids: SourceIds, partyId: number | null, db: DbClient, strict: boolean): Promise<Sources> {
  let party = partyId;
  let quotationId = ids.quotationId;
  let salesOrderId = ids.salesOrderId;
  let deal: DealSrc | null = null;
  let quotation: QuotationSrc | null = null;
  let salesOrder: SalesOrderSrc | null = null;

  if (ids.dealId) {
    deal = await db.deal.findUnique({ where: { id: ids.dealId }, select: sourceSelect.deal });
    if (!deal) throw new HttpError(`Deal #${ids.dealId} not found`, 422);
    if (strict && LOST_DEAL_STAGES.includes(deal.stage)) throw new HttpError(`Deal ${deal.number} is lost — a proforma cannot be raised on it`, 409);
    if (!deal.partyId) throw new HttpError(`Deal ${deal.number} has no customer yet — convert its lead to a customer first`, 422);
    if (party && party !== deal.partyId) throw new HttpError(`Deal ${deal.number} belongs to another customer`, 422);
    party = deal.partyId;
    if (!quotationId && deal.quotationId) quotationId = deal.quotationId;
  }
  if (quotationId) {
    quotation = await db.quotation.findUnique({ where: { id: quotationId }, select: sourceSelect.quotation });
    if (!quotation) throw new HttpError(`Quotation #${quotationId} not found`, 422);
    if (strict && quotation.status === "REJECTED") throw new HttpError(`Quotation ${quotation.number} was rejected — a proforma cannot be raised on it`, 409);
    // Round 3 revisions: an outdated revision is not a source either (raise it on the latest revision).
    if (strict && quotation.status === "SUPERSEDED") throw new HttpError(`Quotation ${quotation.number} was revised — raise the proforma on its latest revision`, 409);
    if (party && party !== quotation.partyId) throw new HttpError(`Quotation ${quotation.number} belongs to another customer`, 422);
    party = quotation.partyId;
    const so = quotation.salesOrder;
    if (strict && !salesOrderId && so && so.status !== "CANCELLED") salesOrderId = so.id;
  }
  if (salesOrderId) {
    salesOrder = await db.salesOrder.findUnique({ where: { id: salesOrderId }, select: sourceSelect.salesOrder });
    if (!salesOrder) throw new HttpError(`Sales order #${salesOrderId} not found`, 422);
    if (strict && salesOrder.status === "CANCELLED") throw new HttpError(`Sales order ${salesOrder.number} is cancelled — a proforma cannot be raised on it`, 409);
    if (party && party !== salesOrder.partyId) throw new HttpError(`Sales order ${salesOrder.number} belongs to another customer`, 422);
    if (quotation && salesOrder.quotationId && salesOrder.quotationId !== quotation.id) {
      throw new HttpError(`Sales order ${salesOrder.number} was not raised from quotation ${quotation.number}`, 422);
    }
    party = salesOrder.partyId;
  }
  return { ids: { quotationId: quotation?.id ?? null, salesOrderId: salesOrder?.id ?? null, dealId: deal?.id ?? null }, partyId: party, deal, quotation, salesOrder };
}

type LineDraft = Omit<ProformaLineInput, "gstRate"> & { gstRate: number };

/** Lines a source brings: a sales order's un-invoiced balance, else the quotation's lines. */
async function sourceLines(src: Sources, db: DbClient): Promise<{ lines: LineDraft[]; notices: string[] }> {
  const notices: string[] = [];
  let lines: LineDraft[] = [];
  if (src.salesOrder) {
    const so = src.salesOrder;
    const prior = await db.salesInvoiceLine.findMany({
      where: { invoice: { salesOrderId: so.id, status: { not: "CANCELLED" } } },
      select: { itemId: true, qty: true },
    });
    const invoiced = new Map<number, number>();
    for (const l of prior) invoiced.set(l.itemId, r3((invoiced.get(l.itemId) ?? 0) + Number(l.qty)));
    const gross = r2(so.lines.reduce((s, l) => s + Number(l.amount), 0));
    // A sales order converted from a discounted quotation keeps the discount in its subtotal only.
    const pct = headerDiscountPct(r2(gross - Number(so.subtotal)), gross);
    for (const l of so.lines) {
      const ordered = Number(l.qty);
      const already = invoiced.get(l.itemId) ?? 0;
      const consumed = Math.min(already, ordered);
      invoiced.set(l.itemId, r3(already - consumed));
      const qty = r3(ordered - consumed);
      if (qty <= 0.0005) continue;
      lines.push({ itemId: l.itemId, description: l.description, hsnCode: null, qty, uom: null, rate: Number(l.rate), discountPct: withLineDiscount(l.discountPct, pct), gstRate: Number(l.gstRate) });
    }
    if (pct > 0) notices.push(`The order's discount is applied as ${pct}% on every line.`);
    if (!lines.length) notices.push(`${so.number} is already fully invoiced — nothing is left to bill on it.`);
    else if (prior.length) notices.push(`Prefilled with the un-invoiced balance of ${so.number}.`);
    if (so.status === "DRAFT") notices.push(`${so.number} is still a draft — confirm it before converting this proforma into a tax invoice.`);
  } else if (src.quotation) {
    const q = src.quotation;
    const gross = r2(q.lines.reduce((s, l) => s + Number(l.amount), 0));
    const pct = headerDiscountPct(Number(q.discount), gross);
    lines = q.lines.map((l) => ({
      itemId: l.itemId, description: l.description, hsnCode: null, qty: Number(l.qty), uom: null,
      rate: Number(l.rate), discountPct: withLineDiscount(l.discountPct, pct), gstRate: Number(l.gstRate),
    }));
    if (pct > 0) notices.push(`The quotation's discount of ${fmtMoney(Number(q.discount))} is applied as ${pct}% on every line.`);
    if (lines.some((l) => !l.itemId)) notices.push("Some quotation lines have no item — pick an item for each before saving (a tax invoice needs one).");
  }
  // HSN / UOM from the item master.
  const itemIds = [...new Set(lines.map((l) => l.itemId).filter((x): x is number => Boolean(x)))];
  if (itemIds.length) {
    const items = await db.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, name: true, hsnCode: true, uom: { select: { code: true } } } });
    const byId = new Map(items.map((i) => [i.id, i]));
    lines = lines.map((l) => {
      const it = l.itemId ? byId.get(l.itemId) : undefined;
      return it ? { ...l, description: l.description || it.name, hsnCode: it.hsnCode ?? null, uom: it.uom?.code ?? null } : l;
    });
  }
  return { lines, notices };
}

/* ───────── validation and computation ───────── */

type PreparedLine = {
  sequence: number; itemId: number; description: string; hsnCode: string | null; qty: number; uom: string | null;
  rate: number; discountPct: number; taxableValue: number; gstRate: number; cgst: number; sgst: number; igst: number; lineTotal: number;
};
type Prepared = {
  header: {
    partyId: number; date: Date; validUntil: Date | null; customerRef: string | null; placeOfSupplyStateCode: number; interState: boolean;
    subtotal: number; discountTotal: number; cgstTotal: number; sgstTotal: number; igstTotal: number; roundOff: number; total: number;
    advanceRequestedPct: number | null; advanceRequestedAmount: number | null;
    paymentInstructions: string | null; terms: string | null; notes: string | null;
  };
  lines: PreparedLine[];
};

/** Validate a proforma and compute every line and header amount (GST from the place of supply). */
async function prepareProforma(
  input: ProformaInput,
  db: DbClient,
  opts: { keepItemIds?: Set<number>; keepPartyId?: number | null } = {},
): Promise<Prepared> {
  const party = await db.party.findUnique({ where: { id: input.partyId }, select: { id: true, name: true, type: true, isActive: true, stateCode: true } });
  if (!party) throw new HttpError("Customer not found", 422);
  if (party.type === "SUPPLIER") throw new HttpError(`${party.name} is a supplier — a proforma invoice is raised on a customer`, 422);
  if (!party.isActive && opts.keepPartyId !== party.id) throw new HttpError(`${party.name} is inactive — reactivate the customer first`, 422);

  const date = input.date;
  const dateISO = isoDay(date);
  const validUntil = input.validUntil;
  if (validUntil) {
    const untilISO = isoDay(validUntil);
    if (untilISO < dateISO) throw new HttpError("“Valid until” cannot be before the proforma date", 422);
    if (daysBetweenISO(dateISO, untilISO) > MAX_VALIDITY_DAYS) throw new HttpError(`A proforma can be valid for at most ${MAX_VALIDITY_DAYS} days`, 422);
  }

  const companyState = await companyStateCode(db);
  const pos = input.placeOfSupplyStateCode ?? party.stateCode ?? companyState;
  if (!GST_STATES[pos]) throw new HttpError("Choose a valid place of supply (GST state)", 422);
  const zone = taxZoneError(pos, party.stateCode, companyState, stateLabel);
  if (zone) throw new HttpError(zone, 422);
  const interState = isInterState(pos, companyState);

  if (!input.lines.length) throw new HttpError("Add at least one line", 422);
  if (input.lines.length > MAX_LINES) throw new HttpError(`A proforma can have at most ${MAX_LINES} lines`, 422);
  const itemIds = [...new Set(input.lines.map((l) => l.itemId).filter((x): x is number => Boolean(x)))];
  const items = itemIds.length
    ? await db.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, name: true, isActive: true, hsnCode: true, gstRate: true, uom: { select: { code: true } } } })
    : [];
  const itemById = new Map(items.map((i) => [i.id, i]));

  const lines = input.lines.map((l, i) => {
    const n = i + 1;
    if (!l.itemId) throw new HttpError(`Line ${n}: pick an item — a tax invoice needs an item for HSN, GST and stock`, 422);
    const item = itemById.get(l.itemId);
    if (!item) throw new HttpError(`Line ${n}: item #${l.itemId} not found`, 422);
    if (!item.isActive && !opts.keepItemIds?.has(item.id)) throw new HttpError(`Line ${n}: item ${item.code} is inactive`, 422);
    const qty = r3(l.qty);
    if (!(qty > 0) || qty > 1e9) throw new HttpError(`Line ${n} (${item.code}): quantity must be more than zero`, 422);
    if (!(l.rate >= 0) || l.rate > 1e10) throw new HttpError(`Line ${n} (${item.code}): rate cannot be negative`, 422);
    // The tax invoice stores rates to the paisa (documents.ts createDoc): a finer rate would be
    // rounded there, so the invoice would print qty × rate ≠ amount and value returns differently.
    if (!isPaisaRate(l.rate)) throw new HttpError(`Line ${n} (${item.code}): the rate can have at most 2 decimals (paise)`, 422);
    const rate = r2(l.rate);
    const discountPct = r4(l.discountPct);
    if (!(discountPct >= 0 && discountPct <= 100)) throw new HttpError(`Line ${n} (${item.code}): discount must be between 0 and 100%`, 422);
    const gstRate = l.gstRate === null ? Number(item.gstRate) : r4(l.gstRate);
    if (!(gstRate >= 0 && gstRate <= 100)) throw new HttpError(`Line ${n} (${item.code}): GST rate must be between 0 and 100%`, 422);
    // HSN / SAC and unit always come from the item master: the tax invoice prints the item's HSN
    // (HSN codes are governed through the HSN approval queue) and bills the quantity in the item's
    // unit, so a different code or unit typed here would not match the invoice it converts into.
    const hsnCode = item.hsnCode?.trim() || null;
    const description = (l.description || item.name).slice(0, 300);
    const uom = item.uom?.code?.trim() || null;
    return { itemId: item.id, description, hsnCode, qty, uom, rate, discountPct, gstRate };
  });

  const totals = computeProformaTotals(lines, interState, input.roundToRupee);
  if (!(totals.total > 0)) throw new HttpError("The proforma total must be more than zero", 422);

  let advancePct: number | null = null;
  let advanceAmount: number | null = null;
  if (input.advanceRequestedPct !== null) {
    advancePct = r4(input.advanceRequestedPct);
    if (!(advancePct > 0 && advancePct <= 100)) throw new HttpError("The advance percentage must be more than 0 and at most 100", 422);
    advanceAmount = advanceRequestedAmount(totals.total, advancePct, null);
  } else if (input.advanceRequestedAmount !== null) {
    advanceAmount = r2(input.advanceRequestedAmount);
    if (!(advanceAmount > 0)) throw new HttpError("The advance amount must be more than zero", 422);
    if (advanceAmount > totals.total) throw new HttpError(`The advance requested (${fmtMoney(advanceAmount)}) cannot exceed the proforma total (${fmtMoney(totals.total)})`, 422);
  }

  return {
    header: {
      partyId: party.id,
      date,
      validUntil,
      customerRef: input.customerRef,
      placeOfSupplyStateCode: pos,
      interState,
      subtotal: totals.subtotal,
      discountTotal: totals.discountTotal,
      cgstTotal: totals.cgstTotal,
      sgstTotal: totals.sgstTotal,
      igstTotal: totals.igstTotal,
      roundOff: totals.roundOff,
      total: totals.total,
      advanceRequestedPct: advancePct,
      advanceRequestedAmount: advanceAmount,
      paymentInstructions: input.paymentInstructions,
      terms: input.terms,
      notes: input.notes,
    },
    lines: lines.map((l, i) => ({
      sequence: i + 1,
      ...l,
      taxableValue: totals.lines[i].taxableValue,
      cgst: totals.lines[i].cgst,
      sgst: totals.lines[i].sgst,
      igst: totals.lines[i].igst,
      lineTotal: totals.lines[i].lineTotal,
    })),
  };
}

/**
 * A proforma against a sales order cannot ask for more than the order still has to invoice
 * (the invoice API enforces the same limit when the proforma is converted).
 */
async function checkSalesOrderBalance(salesOrderId: number, lines: { itemId: number; qty: number }[], db: DbClient): Promise<void> {
  const so = await db.salesOrder.findUnique({ where: { id: salesOrderId }, select: { number: true, lines: { select: { itemId: true, qty: true } } } });
  if (!so) throw new HttpError("Sales order not found", 422);
  const ordered = sumQtyByItem(so.lines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })));
  const prior = await db.salesInvoiceLine.findMany({
    where: { invoice: { salesOrderId, status: { not: "CANCELLED" } } },
    select: { itemId: true, qty: true },
  });
  const invoiced = sumQtyByItem(prior.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })));
  const wanted = sumQtyByItem(lines);
  const codes = new Map((await db.item.findMany({ where: { id: { in: [...wanted.keys()] } }, select: { id: true, code: true } })).map((i) => [i.id, i.code]));
  for (const [itemId, qty] of wanted) {
    const code = codes.get(itemId) ?? `#${itemId}`;
    const orderedQty = ordered.get(itemId);
    if (orderedQty === undefined) throw new HttpError(`${code} is not on sales order ${so.number} — a proforma against the order can only bill its items`, 422);
    const left = r3(orderedQty - (invoiced.get(itemId) ?? 0));
    if (qty > left + 0.0005) {
      throw new HttpError(`Sales order ${so.number} has only ${Math.max(0, left)} of ${code} left to invoice (ordered ${orderedQty}, invoiced ${r3(orderedQty - left)}); this proforma asks for ${qty}`, 422);
    }
  }
}

async function logDealNote(db: DbClient, pi: { dealId: number | null; partyId: number }, subject: string, user: SessionUser, notes?: string | null) {
  if (!pi.dealId) return;
  await db.crmActivity.create({ data: { type: "NOTE", subject: subject.slice(0, 200), notes: notes ?? null, dealId: pi.dealId, partyId: pi.partyId, userId: user.id } });
}

/* ───────── create / update / delete ───────── */

function lineToInput(l: LineDraft | ProformaLineInput): ProformaLineInput {
  return { ...l };
}

/** Body → validated row data for a new proforma (defaults from the source documents). */
async function buildCreate(d: ParsedBody, db: DbClient): Promise<{ data: Prepared; sources: Sources }> {
  const sources = await resolveSources(
    { quotationId: d.quotationId ?? null, salesOrderId: d.salesOrderId ?? null, dealId: d.dealId ?? null },
    d.partyId ?? null,
    db,
    true,
  );
  if (!sources.partyId) throw new HttpError("Select the customer", 422);
  let lines = parseLines(d.lines);
  if ((!lines || !lines.length) && (sources.salesOrder || sources.quotation)) {
    lines = (await sourceLines(sources, db)).lines.map(lineToInput);
  }
  const date = dayOf(d.date, "proforma date") ?? businessDay();
  const validUntilRaw = dayOf(d.validUntil, "validity date");
  const validUntil = validUntilRaw ?? dayFromISO(addDaysISO(isoDay(date), DEFAULT_VALIDITY_DAYS));
  const advance = advanceOf(d, { pct: null, amount: null });
  const input: ProformaInput = {
    partyId: sources.partyId,
    date,
    validUntil,
    customerRef: d.customerRef || null,
    placeOfSupplyStateCode: d.placeOfSupplyStateCode ?? null,
    advanceRequestedPct: advance.pct,
    advanceRequestedAmount: advance.amount,
    roundToRupee: d.roundToRupee ?? true,
    paymentInstructions: d.paymentInstructions || null,
    terms: d.terms || null,
    notes: d.notes || null,
    ...sources.ids,
    lines: lines ?? [],
  };
  const data = await prepareProforma(input, db);
  if (sources.ids.salesOrderId) await checkSalesOrderBalance(sources.ids.salesOrderId, data.lines, db);
  return { data, sources };
}

export async function createProforma(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(bodySchema, body);
  const row = await prisma.$transaction(async (tx) => {
    const { data, sources } = await buildCreate(d, tx);
    const number = await nextNumber("PI", tx);
    const sendNow = d.sendNow === true;
    const created = await tx.proformaInvoice.create({
      data: {
        number,
        ...data.header,
        ...sources.ids,
        status: "DRAFT",
        createdById: user.id,
        lines: { create: data.lines },
      },
    });
    await audit(user.email, "CREATE", "ProformaInvoice", created.id, tx);
    if (sendNow) {
      const blocker = actionBlocker("send", created, todayISO());
      if (blocker) throw new HttpError(blocker, 409);
      await tx.proformaInvoice.update({ where: { id: created.id }, data: { status: "SENT", sentAt: new Date() } });
      await audit(user.email, "SEND", "ProformaInvoice", created.id, tx);
    }
    await logDealNote(tx, created, `Proforma ${number} ${sendNow ? "sent" : "drafted"} for ${fmtMoney(Number(created.total))}`, user);
    return { id: created.id, number, status: sendNow ? "SENT" : "DRAFT" };
  });
  return ok(row);
}

export async function updateProforma(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(bodySchema, body);
  await prisma.$transaction(async (tx) => {
    const cur = await tx.proformaInvoice.findUnique({ where: { id }, include: { lines: { orderBy: [{ sequence: "asc" }, { id: "asc" }] } } });
    if (!cur) throw new HttpError("Proforma invoice not found", 404);
    const blocker = actionBlocker("edit", cur, todayISO());
    if (blocker) throw new HttpError(blocker, 409);
    for (const [key, value] of [["quotationId", d.quotationId], ["salesOrderId", d.salesOrderId], ["dealId", d.dealId]] as const) {
      if (value !== undefined && (value ?? null) !== cur[key]) {
        throw new HttpError("The source document of a proforma cannot be changed — create a new proforma from the other document instead", 422);
      }
    }
    const partyId = d.partyId === undefined ? cur.partyId : d.partyId;
    if (!partyId) throw new HttpError("Select the customer", 422);
    // Advances are booked to the customer's account and capped at the proforma's value (advances.ts).
    const advances = await tx.partyAdvance.findMany({
      where: { proformaInvoiceId: id },
      select: { number: true, amount: true, refundedAmount: true, status: true },
    });
    if (partyId !== cur.partyId) {
      if (advances.length) {
        throw new HttpError(`Advances (${advances.map((a) => a.number).join(", ")}) are recorded against ${cur.number} for this customer — the customer cannot be changed; copy the proforma for the other customer instead`, 422);
      }
      if (cur.status !== "DRAFT") {
        throw new HttpError(`${cur.number} was already sent to the customer — the customer cannot be changed; copy it into a new proforma for the other customer`, 422);
      }
    }
    // Links stay as created; the customer must still be theirs.
    await resolveSources({ quotationId: cur.quotationId, salesOrderId: cur.salesOrderId, dealId: cur.dealId }, partyId, tx, false);
    const lines = parseLines(d.lines) ?? cur.lines.map((l) => ({
      itemId: l.itemId, description: l.description, hsnCode: l.hsnCode, qty: Number(l.qty), uom: l.uom,
      rate: Number(l.rate), discountPct: Number(l.discountPct), gstRate: Number(l.gstRate),
    }));
    const date = dayOf(d.date, "proforma date") ?? (d.date === "" ? businessDay() : cur.date);
    const validUntil = d.validUntil === undefined ? cur.validUntil : dayOf(d.validUntil, "validity date") ?? dayFromISO(addDaysISO(isoDay(date), DEFAULT_VALIDITY_DAYS));
    const advance = advanceOf(d, {
      pct: cur.advanceRequestedPct === null ? null : Number(cur.advanceRequestedPct),
      amount: cur.advanceRequestedPct === null && cur.advanceRequestedAmount !== null ? Number(cur.advanceRequestedAmount) : null,
    });
    const wasRounded = Number(cur.roundOff) !== 0 || Number.isInteger(Number(cur.total));
    const keep = <T,>(v: string | undefined, current: T): string | null | T => (v === undefined ? current : v || null);
    const input: ProformaInput = {
      partyId,
      date,
      validUntil,
      customerRef: keep(d.customerRef, cur.customerRef),
      placeOfSupplyStateCode: d.placeOfSupplyStateCode === undefined
        ? (d.partyId !== undefined && d.partyId !== cur.partyId ? null : cur.placeOfSupplyStateCode)
        : d.placeOfSupplyStateCode,
      advanceRequestedPct: advance.pct,
      advanceRequestedAmount: advance.amount,
      roundToRupee: d.roundToRupee ?? wasRounded,
      paymentInstructions: keep(d.paymentInstructions, cur.paymentInstructions),
      terms: keep(d.terms, cur.terms),
      notes: keep(d.notes, cur.notes),
      quotationId: cur.quotationId,
      salesOrderId: cur.salesOrderId,
      dealId: cur.dealId,
      lines,
    };
    const data = await prepareProforma(input, tx, {
      keepItemIds: new Set(cur.lines.map((l) => l.itemId).filter((x): x is number => Boolean(x))),
      keepPartyId: cur.partyId,
    });
    if (cur.salesOrderId) await checkSalesOrderBalance(cur.salesOrderId, data.lines, tx);
    const held = advanceSummary(advances).net;
    if (held > 0 && data.header.total + 0.01 < held) {
      throw new HttpError(`${fmtMoney(held)} has already been received as advance against ${cur.number}, so its total cannot go below that (it would be ${fmtMoney(data.header.total)}) — refund the excess advance first`, 422);
    }
    const claim = await tx.proformaInvoice.updateMany({ where: { id, status: cur.status }, data: data.header });
    if (claim.count !== 1) throw new HttpError("The proforma changed while saving — refresh and try again", 409);
    await tx.proformaInvoiceLine.deleteMany({ where: { proformaId: id } });
    await tx.proformaInvoiceLine.createMany({ data: data.lines.map((l) => ({ ...l, proformaId: id })) });
    await audit(user.email, "UPDATE", "ProformaInvoice", id, tx);
  });
  return ok({ id });
}

export async function deleteProforma(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const pi = await tx.proformaInvoice.findUnique({ where: { id }, select: { id: true, status: true, validUntil: true, invoiceId: true } });
    if (!pi) throw new HttpError("Proforma invoice not found", 404);
    // Any advance, even a cancelled one, keeps the proforma (deleting would orphan its history).
    const advanceCount = await tx.partyAdvance.count({ where: { proformaInvoiceId: id } });
    const blocker = actionBlocker("delete", { ...pi, advanceCount }, todayISO());
    if (blocker) throw new HttpError(blocker, 409);
    const gone = await tx.proformaInvoice.deleteMany({ where: { id, status: "DRAFT" } });
    if (gone.count !== 1) throw new HttpError("The proforma changed before it could be deleted — refresh and try again", 409);
    await audit(user.email, "DELETE", "ProformaInvoice", id, tx);
  });
  return ok({ id, deleted: true });
}

/* ───────── status actions ───────── */

const stateSelect = { id: true, number: true, status: true, validUntil: true, invoiceId: true, dealId: true, partyId: true, total: true, convertedAt: true } as const;

async function stateOf(id: number, db: DbClient) {
  const pi = await db.proformaInvoice.findUnique({ where: { id }, select: { ...stateSelect, invoice: { select: { id: true, number: true, status: true } } } });
  if (!pi) throw new HttpError("Proforma invoice not found", 404);
  const state: ProformaState = { status: pi.status, validUntil: pi.validUntil, invoiceId: pi.invoiceId, invoiceStatus: pi.invoice?.status ?? null };
  return { pi, state };
}

function blockOr(action: ProformaAction, state: ProformaState): void {
  const blocker = actionBlocker(action, state, todayISO());
  if (blocker) throw new HttpError(blocker, 409);
}

async function sendOrAccept(id: number, action: "send" | "accept", user: SessionUser): Promise<Response> {
  const next = action === "send" ? "SENT" : "ACCEPTED";
  await prisma.$transaction(async (tx) => {
    const { pi, state } = await stateOf(id, tx);
    blockOr(action, state);
    const claim = await tx.proformaInvoice.updateMany({
      where: { id, status: pi.status },
      data: action === "send" ? { status: "SENT", sentAt: new Date() } : { status: "ACCEPTED", acceptedAt: new Date() },
    });
    if (claim.count !== 1) throw new HttpError("The proforma changed meanwhile — refresh and try again", 409);
    await audit(user.email, action === "send" ? "SEND" : "ACCEPT", "ProformaInvoice", id, tx);
    await logDealNote(tx, pi, action === "send"
      ? `Proforma ${pi.number} sent to the customer (${fmtMoney(Number(pi.total))})`
      : `Proforma ${pi.number} accepted by the customer (${fmtMoney(Number(pi.total))})`, user);
  });
  return ok({ id, status: next });
}

async function cancelProforma(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parseBody(reasonSchema, body);
  if (!reason || reason.length < CANCEL_REASON_MIN) throw new HttpError(`Give a reason for cancelling (at least ${CANCEL_REASON_MIN} characters)`, 422);
  await prisma.$transaction(async (tx) => {
    const { pi, state } = await stateOf(id, tx);
    blockOr("cancel", state);
    const claim = await tx.proformaInvoice.updateMany({
      where: { id, status: pi.status, invoiceId: pi.invoiceId },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
    });
    if (claim.count !== 1) throw new HttpError("The proforma changed meanwhile — refresh and try again", 409);
    await audit(user.email, "CANCEL", "ProformaInvoice", id, tx);
    await logDealNote(tx, pi, `Proforma ${pi.number} cancelled`, user, reason);
  });
  return ok({ id, status: "CANCELLED" });
}

/* ───────── conversion into a tax invoice ───────── */

export type InvoicePlanMode = "plain" | "header-discount" | "net-rate";

export type InvoicePlanInput = {
  number: string;
  partyId: number;
  customerRef: string | null;
  interState: boolean;
  subtotal: number;
  discountTotal: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  roundOff: number;
  total: number;
  lines: { itemId: number | null; description: string; qty: number; rate: number; discountPct: number; taxableValue: number; gstRate: number }[];
};

/** r2(qty × rate): the amount documents.ts createDoc stores on a tax-invoice line. */
const invoiceLineAmount = (qty: number, rate: number) => r2(qty * rate);
const toPaise = (rupees: number) => Math.round(rupees * 100);

/**
 * Tax-invoice lines for `qty` units worth `taxable` in all, every rate in whole paise, whose
 * amounts (r2(qty × rate), as createDoc stores them) add up to `taxable` exactly.
 *
 * createDoc keeps a line's rate to the paisa but its amount from the rate it was given, so a finer
 * net rate (899.99 for 3 units = 299.99667) would be stored as 3 × 300.00 = 899.99: the invoice
 * would print qty × rate ≠ amount and a sales return (valued at the stored rate) would credit 900.
 *  - one line when a paisa rate gives the taxable value (3 units, 900.00 → 3 × 300.00);
 *  - otherwise the units split between the rate rounded down and the next paisa
 *    (3 units, 899.99 → 1 × 299.99 + 2 × 300.00); a fraction of a unit joins one of the two.
 * Null when no such lines exist (not expected for a positive quantity).
 */
export function paisaRateLines(qty: number, taxable: number): { qty: number; rate: number }[] | null {
  const target = toPaise(taxable);
  const milli = Math.round(qty * 1000);
  if (!(milli > 0) || !(target >= 0)) return null;
  const units = milli / 1000; // the quantity as the invoice stores it (3 decimals)
  const amountOf = (q: number, ratePaise: number) => toPaise(invoiceLineAmount(q, ratePaise / 100));
  const ideal = (target * 1000) / milli; // paise per unit
  const base = Math.round(ideal);
  for (const c of [base, Math.floor(ideal), Math.ceil(ideal), base - 1, base + 1]) {
    if (c >= 0 && amountOf(units, c) === target) return [{ qty: units, rate: c / 100 }];
  }
  const whole = Math.floor(milli / 1000);
  const fraction = (milli % 1000) / 1000;
  if (whole < 1) return null;
  const low = Math.floor(ideal);
  // `up` units at low + 1 paisa and the rest at `low`; the fraction (if any) at low or low + 1.
  for (const fractionAt of fraction > 0 ? [low, low + 1] : [low]) {
    const up = target - whole * low - (fraction > 0 ? amountOf(fraction, fractionAt) : 0);
    if (up < 0 || up > whole) continue;
    const atLow = r3(whole - up + (fraction > 0 && fractionAt === low ? fraction : 0));
    const atHigh = r3(up + (fraction > 0 && fractionAt === low + 1 ? fraction : 0));
    const lines = [{ qty: atLow, rate: low / 100 }, { qty: atHigh, rate: (low + 1) / 100 }].filter((l) => l.qty > 0);
    if (lines.reduce((s, l) => s + amountOf(l.qty, Math.round(l.rate * 100)), 0) === target) return lines;
  }
  return null;
}

/**
 * The createDoc("invoices") body for a proforma, chosen so the tax invoice computes exactly the
 * proforma's taxable value, CGST / SGST / IGST, round off and total (simulated with the invoice's
 * own computeTaxTotals), with every invoice line at a paisa rate (qty × rate = amount):
 *  - "plain": no line discounts — same lines and rates;
 *  - "header-discount": the line discounts as the invoice's header discount (shown on the invoice),
 *    when its pro-rata split reproduces the same GST;
 *  - "net-rate": otherwise each line at its net rate (taxable value / qty), split over two
 *    adjacent paisa rates where no single paisa rate gives the line's taxable value.
 */
export function planInvoiceFromProforma(
  pi: InvoicePlanInput,
  opts: { date: string; dueDate?: string | null; salesOrderId?: number | null },
): { body: Record<string, unknown>; mode: InvoicePlanMode } {
  const missing = pi.lines.findIndex((l) => !l.itemId);
  if (missing >= 0) {
    throw new HttpError(`Line ${missing + 1} (${pi.lines[missing].description || "no description"}) has no item — the item was removed from the master; a tax invoice needs an item on every line`, 422);
  }
  const intra = !pi.interState;
  const taxable = r2(pi.subtotal - pi.discountTotal);
  const matches = (t: Totals) =>
    r2(t.subtotal - t.discount) === taxable && t.cgst === pi.cgstTotal && t.sgst === pi.sgstTotal && t.igst === pi.igstTotal
    && r2(t.total + pi.roundOff) === pi.total;
  const simulate = (lines: { qty: number; rate: number; gstRate: number }[], discount: number) =>
    computeTaxTotals(lines.map((l) => ({ amount: invoiceLineAmount(l.qty, l.rate), gstRate: l.gstRate })), intra, discount);
  type PlanLine = { itemId: number | null; description: string; qty: number; rate: number; gstRate: number };

  const gross: PlanLine[] = pi.lines.map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty, rate: l.rate, gstRate: l.gstRate }));
  // Proformas keep rates to the paisa; an older finer rate is billed through net rates instead.
  const paisaGross = gross.every((l) => isPaisaRate(l.rate));
  const discounted = pi.lines.some((l) => invoiceLineAmount(l.qty, l.rate) !== l.taxableValue);
  let mode: InvoicePlanMode;
  let lines = gross;
  let discount = 0;
  if (paisaGross && !discounted && matches(simulate(gross, 0))) {
    mode = "plain";
  } else if (paisaGross && discounted && matches(simulate(gross, pi.discountTotal))) {
    mode = "header-discount";
    discount = pi.discountTotal;
  } else {
    mode = "net-rate";
    const parts = pi.lines.map((l) => paisaRateLines(l.qty, l.taxableValue));
    const split = (order: "low-first" | "high-first"): PlanLine[] | null => {
      if (parts.some((p) => !p)) return null;
      return pi.lines.flatMap((l, i) => {
        const p = order === "low-first" ? parts[i]! : [...parts[i]!].reverse();
        return p.map((x) => ({ itemId: l.itemId, description: l.description, qty: x.qty, rate: x.rate, gstRate: l.gstRate }));
      });
    };
    // Splitting a line changes how the invoice adds up its GST (two terms instead of one), which
    // can tip a sum lying exactly on half a paisa; try the other order, then one line per proforma
    // line at the exact net rate (the proforma's own terms, so it always reproduces its GST).
    const exact: PlanLine[] = pi.lines.map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty, rate: l.qty > 0 ? l.taxableValue / l.qty : 0, gstRate: l.gstRate }));
    const chosen = [split("low-first"), split("high-first"), exact].find((c): c is PlanLine[] => Boolean(c) && matches(simulate(c!, 0)));
    if (!chosen) {
      throw new HttpError(`The tax invoice would not reproduce the totals of ${pi.number} — check the lines and try again`, 409);
    }
    lines = chosen;
  }
  const notes = [
    `Against proforma ${pi.number}`,
    pi.customerRef ? `Customer ref. ${pi.customerRef}` : null,
    mode === "net-rate" ? "Rates are net of the proforma's line discounts" : null,
  ].filter(Boolean).join(" · ");
  return {
    mode,
    body: {
      partyId: pi.partyId,
      date: opts.date,
      ...(opts.dueDate ? { dueDate: opts.dueDate } : {}),
      ...(opts.salesOrderId ? { salesOrderId: opts.salesOrderId } : {}),
      discount,
      roundOff: pi.roundOff,
      notes,
      // The proforma's rates and discount are final: the invoice must not take the sales order's line
      // discounts or its freight / packing on top (round 6 carries those from an order by default).
      freight: 0,
      packing: 0,
      lines: lines.map((l) => ({ itemId: l.itemId, description: l.description, qty: l.qty, rate: l.rate, gstRate: l.gstRate, discountPct: 0 })),
    },
  };
}

function planInputOf(pi: {
  number: string; partyId: number; customerRef: string | null; interState: boolean;
  subtotal: unknown; discountTotal: unknown; cgstTotal: unknown; sgstTotal: unknown; igstTotal: unknown; roundOff: unknown; total: unknown;
  lines: { itemId: number | null; description: string; qty: unknown; rate: unknown; discountPct: unknown; taxableValue: unknown; gstRate: unknown }[];
}): InvoicePlanInput {
  return {
    number: pi.number, partyId: pi.partyId, customerRef: pi.customerRef, interState: pi.interState,
    subtotal: Number(pi.subtotal), discountTotal: Number(pi.discountTotal), cgstTotal: Number(pi.cgstTotal),
    sgstTotal: Number(pi.sgstTotal), igstTotal: Number(pi.igstTotal), roundOff: Number(pi.roundOff), total: Number(pi.total),
    lines: pi.lines.map((l) => ({
      itemId: l.itemId, description: l.description, qty: Number(l.qty), rate: Number(l.rate),
      discountPct: Number(l.discountPct), taxableValue: Number(l.taxableValue), gstRate: Number(l.gstRate),
    })),
  };
}

/** The sales order a converted invoice is billed against: the proforma's, else its quotation's live order. */
function invoiceSalesOrderId(pi: { salesOrderId: number | null; quotation: { salesOrder: { id: number; status: string } | null } | null }): number | null {
  if (pi.salesOrderId) return pi.salesOrderId;
  const so = pi.quotation?.salesOrder;
  return so && so.status !== "CANCELLED" ? so.id : null;
}

export function canConvertProforma(role: string): boolean {
  return can(role, "proforma-invoices", "write") && can(role, "invoices", "write");
}

/**
 * Convert an accepted proforma: a DRAFT sales invoice through the standard invoice path
 * (createDoc), linked back as invoiceId. Claimed first, so a double click cannot bill twice;
 * released again when the invoice cannot be created.
 */
async function convertProforma(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!canConvertProforma(user.role)) return bad(`Your role (${user.role}) cannot create tax invoices from proformas`, 403);
  const opts = parseBody(convertSchema, body);
  const pi = await prisma.proformaInvoice.findUnique({
    where: { id },
    include: {
      lines: { orderBy: [{ sequence: "asc" }, { id: "asc" }] },
      party: { select: { id: true, name: true, type: true, stateCode: true } },
      invoice: { select: { id: true, number: true, status: true } },
      quotation: { select: { salesOrder: { select: { id: true, status: true } } } },
    },
  });
  if (!pi) return bad("Proforma invoice not found", 404);
  blockOr("convert", { status: pi.status, validUntil: pi.validUntil, invoiceId: pi.invoiceId, invoiceStatus: pi.invoice?.status ?? null });
  if (pi.party.type === "SUPPLIER") return bad(`${pi.party.name} is now a supplier only — make it a customer before invoicing`, 422);
  const companyState = await companyStateCode();
  const invoiceInter = isInterState(pi.party.stateCode ?? null, companyState);
  if (invoiceInter !== pi.interState) {
    return bad(
      `${pi.party.name}'s GST state is now ${stateLabel(pi.party.stateCode ?? companyState)}, so its tax invoice would charge ${invoiceInter ? "IGST" : "CGST + SGST"} while this proforma charges ${pi.interState ? "IGST" : "CGST + SGST"} — issue a fresh proforma for the customer's current registration`,
      422,
    );
  }
  const date = dayOf(opts.date, "invoice date") ?? businessDay();
  if (isoDay(date) < isoDay(pi.date)) return bad("The invoice date cannot be before the proforma date", 422);
  const dueDate = dayOf(opts.dueDate, "due date");
  if (dueDate && dueDate < date) return bad("The due date cannot be before the invoice date", 422);
  const salesOrderId = invoiceSalesOrderId(pi);
  if (salesOrderId) {
    // The invoice API bills an order only once it is confirmed; say so in the proforma's terms.
    const so = await prisma.salesOrder.findUnique({ where: { id: salesOrderId }, select: { number: true, status: true } });
    if (so?.status === "CANCELLED") {
      return bad(`Sales order ${so.number} was cancelled, so ${pi.number} cannot be billed against it — cancel the proforma, or raise a fresh one`, 409);
    }
    if (so?.status === "DRAFT") return bad(`Sales order ${so.number} is still a draft — confirm it before converting ${pi.number} into a tax invoice`, 409);
  }
  const plan = planInvoiceFromProforma(planInputOf(pi), {
    date: isoDay(date),
    dueDate: dueDate ? isoDay(dueDate) : null,
    salesOrderId,
  });

  // Claim: a parallel request finds the proforma already converting.
  const claimAt = new Date();
  const previous = { status: pi.status, invoiceId: pi.invoiceId, convertedAt: pi.convertedAt };
  const claim = await prisma.proformaInvoice.updateMany({
    where: { id, status: pi.status, invoiceId: pi.invoiceId, convertedAt: pi.convertedAt },
    data: { status: "CONVERTED", invoiceId: null, convertedAt: claimAt },
  });
  if (claim.count !== 1) return bad("This proforma is being converted or was changed by someone else — refresh the page", 409);
  const release = () => prisma.proformaInvoice.updateMany({ where: { id, status: "CONVERTED", invoiceId: null, convertedAt: claimAt }, data: previous });

  let invoiceId: number;
  try {
    const res = await createDoc("invoices", plan.body, user);
    const data = (await res.json().catch(() => ({}))) as { id?: unknown; error?: string };
    const createdId = Number(data.id);
    if (!res.ok || !Number.isSafeInteger(createdId) || createdId <= 0) {
      await release();
      return bad(data.error ?? "The tax invoice could not be created", res.ok ? 500 : res.status);
    }
    invoiceId = createdId;
  } catch (err) {
    await release();
    throw err;
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const inv = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { id: true, number: true, total: true, cgst: true, sgst: true, igst: true } });
      // Defensive: the customer's state could change between the check above and createDoc.
      const same = Number(inv.total) === Number(pi.total) && Number(inv.cgst) === Number(pi.cgstTotal)
        && Number(inv.sgst) === Number(pi.sgstTotal) && Number(inv.igst) === Number(pi.igstTotal);
      if (!same) throw new HttpError(`The tax invoice came out at ${fmtMoney(Number(inv.total))} instead of ${fmtMoney(Number(pi.total))} — nothing was converted; check the customer's GST state and try again`, 409);
      const linked = await tx.proformaInvoice.updateMany({ where: { id, status: "CONVERTED", invoiceId: null, convertedAt: claimAt }, data: { invoiceId } });
      if (linked.count !== 1) throw new HttpError("The proforma changed while converting — refresh the page", 409);
      await audit(user.email, "CONVERT", "ProformaInvoice", id, tx);
      await logDealNote(tx, pi, `Proforma ${pi.number} converted into tax invoice ${inv.number}`, user);
      return { id, invoiceId, invoiceNumber: inv.number, mode: plan.mode };
    });
    return ok(result);
  } catch (err) {
    // Undo: the draft invoice posted nothing (no journal, no stock) and nothing else points at it yet.
    await prisma.salesInvoice.deleteMany({ where: { id: invoiceId, status: "DRAFT" } }).catch(() => undefined);
    await audit(user.email, "DELETE", "SalesInvoice", invoiceId).catch(() => undefined);
    await release();
    throw err;
  }
}

export async function proformaAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  switch (action) {
    case "send":
    case "accept":
      return sendOrAccept(id, action, user);
    case "cancel":
      return cancelProforma(id, body, user);
    case "convert":
      return convertProforma(id, body, user);
    default:
      return bad(`Unknown proforma action: ${action}`, 404);
  }
}

/* ───────── read ───────── */

export const proformaInclude = {
  party: true,
  lines: {
    orderBy: [{ sequence: "asc" }, { id: "asc" }],
    include: { item: { select: { id: true, code: true, name: true, isActive: true } } },
  },
  quotation: { select: { id: true, number: true, status: true, salesOrder: { select: { id: true, number: true, status: true } } } },
  salesOrder: { select: { id: true, number: true, status: true } },
  deal: { select: { id: true, number: true, name: true, stage: true } },
  invoice: { select: { id: true, number: true, status: true, date: true, total: true } },
  advances: {
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: {
      id: true, number: true, date: true, mode: true, reference: true, amount: true, adjustedAmount: true,
      refundedAmount: true, tdsAmount: true, status: true,
    },
  },
} satisfies Prisma.ProformaInvoiceInclude;

export async function loadProforma(id: number, db: DbClient = prisma) {
  return db.proformaInvoice.findUnique({ where: { id }, include: proformaInclude });
}
export type LoadedProforma = NonNullable<Awaited<ReturnType<typeof loadProforma>>>;

/** Advances received against a proforma: gross received, refunded and the net still held. */
export function advanceSummary(advances: { amount: unknown; refundedAmount: unknown; status: string }[]) {
  const live = advances.filter((a) => a.status !== "CANCELLED");
  const received = r2(live.reduce((s, a) => s + Number(a.amount), 0));
  const refunded = r2(live.reduce((s, a) => s + Number(a.refundedAmount), 0));
  return { count: live.length, received, refunded, net: r2(received - refunded) };
}

/** Plain JSON view of a loaded proforma: numbers, derived status and the actions allowed now. */
export function proformaView(pi: LoadedProforma, today: string = todayISO()) {
  const state: ProformaState = {
    status: pi.status, validUntil: pi.validUntil, invoiceId: pi.invoiceId, invoiceStatus: pi.invoice?.status ?? null,
    // Same rule as deleteProforma: any advance, cancelled or not, keeps the proforma.
    advanceCount: pi.advances.length,
  };
  const actions = (["edit", "send", "accept", "convert", "cancel", "delete"] as const)
    .filter((a) => actionBlocker(a, state, today) === null);
  return {
    id: pi.id,
    number: pi.number,
    date: isoDay(pi.date),
    validUntil: isoDay(pi.validUntil) || null,
    status: pi.status,
    displayStatus: displayStatus(pi, today),
    invoiceLinkBroken: invoiceLinkBroken(state),
    party: { id: pi.party.id, code: pi.party.code, name: pi.party.name, gstin: pi.party.gstin, stateCode: pi.party.stateCode },
    customerRef: pi.customerRef,
    placeOfSupplyStateCode: pi.placeOfSupplyStateCode,
    interState: pi.interState,
    subtotal: Number(pi.subtotal),
    discountTotal: Number(pi.discountTotal),
    taxable: r2(Number(pi.subtotal) - Number(pi.discountTotal)),
    cgstTotal: Number(pi.cgstTotal),
    sgstTotal: Number(pi.sgstTotal),
    igstTotal: Number(pi.igstTotal),
    roundOff: Number(pi.roundOff),
    total: Number(pi.total),
    advanceRequestedPct: pi.advanceRequestedPct === null ? null : Number(pi.advanceRequestedPct),
    advanceRequestedAmount: pi.advanceRequestedAmount === null ? null : Number(pi.advanceRequestedAmount),
    advanceReceived: advanceSummary(pi.advances),
    paymentInstructions: pi.paymentInstructions,
    terms: pi.terms,
    notes: pi.notes,
    quotation: pi.quotation ? { id: pi.quotation.id, number: pi.quotation.number } : null,
    salesOrder: pi.salesOrder,
    deal: pi.deal ? { id: pi.deal.id, number: pi.deal.number, name: pi.deal.name } : null,
    invoice: pi.invoice ? { id: pi.invoice.id, number: pi.invoice.number, status: pi.invoice.status } : null,
    sentAt: pi.sentAt, acceptedAt: pi.acceptedAt, convertedAt: pi.convertedAt, cancelledAt: pi.cancelledAt, cancelReason: pi.cancelReason,
    lines: pi.lines.map((l) => ({
      id: l.id, sequence: l.sequence, itemId: l.itemId, itemCode: l.item?.code ?? null, description: l.description, hsnCode: l.hsnCode,
      qty: Number(l.qty), uom: l.uom, rate: Number(l.rate), discountPct: Number(l.discountPct), taxableValue: Number(l.taxableValue),
      gstRate: Number(l.gstRate), cgst: Number(l.cgst), sgst: Number(l.sgst), igst: Number(l.igst), lineTotal: Number(l.lineTotal),
    })),
    advances: pi.advances.map((a) => ({ ...a, date: isoDay(a.date), amount: Number(a.amount), adjustedAmount: Number(a.adjustedAmount), refundedAmount: Number(a.refundedAmount), tdsAmount: Number(a.tdsAmount) })),
    actions,
  };
}

export async function getProforma(id: number): Promise<Response> {
  const pi = await loadProforma(id);
  if (!pi) return bad("Proforma invoice not found", 404);
  return ok(proformaView(pi));
}

const LIST_STATUSES = ["DRAFT", "SENT", "ACCEPTED", "CONVERTED", "CANCELLED", "EXPIRED"] as const;

/**
 * The database filter for a list status. EXPIRED is derived (a draft or sent proforma whose
 * validity date is before today, IST); DRAFT and SENT then mean the ones still valid.
 */
function statusWhere(status: string, today: string): Prisma.ProformaInvoiceWhereInput | null {
  if (!(LIST_STATUSES as readonly string[]).includes(status)) return null;
  const todayStart = dayFromISO(today);
  if (status === "EXPIRED") return { status: { in: ["DRAFT", "SENT"] }, validUntil: { lt: todayStart } };
  if (status === "DRAFT" || status === "SENT") {
    return { status: status as "DRAFT" | "SENT", OR: [{ validUntil: null }, { validUntil: { gte: todayStart } }] };
  }
  return { status: status as "ACCEPTED" | "CONVERTED" | "CANCELLED" };
}

/**
 * List rows (newest first, at most 1000). Filters, applied in the database: ?status= (incl.
 * EXPIRED), ?partyId=, ?q= (number, customer name / code, customer reference, quotation, sales
 * order, deal or tax invoice number).
 */
export async function listProformas(sp: URLSearchParams): Promise<Response> {
  const today = todayISO();
  const partyId = posInt(sp.get("partyId"));
  const status = (sp.get("status") ?? "").trim().toUpperCase();
  const q = (sp.get("q") ?? "").trim().slice(0, 100);
  const where: Prisma.ProformaInvoiceWhereInput[] = [];
  if (partyId) where.push({ partyId });
  if (status) {
    const byStatus = statusWhere(status, today);
    if (!byStatus) return bad(`Unknown status "${status}" — use one of ${LIST_STATUSES.join(", ")}`, 400);
    where.push(byStatus);
  }
  if (q) {
    // SQLite LIKE: case-insensitive for ASCII.
    where.push({
      OR: [
        { number: { contains: q } },
        { customerRef: { contains: q } },
        { party: { name: { contains: q } } },
        { party: { code: { contains: q } } },
        { quotation: { number: { contains: q } } },
        { salesOrder: { number: { contains: q } } },
        { deal: { number: { contains: q } } },
        { invoice: { number: { contains: q } } },
      ],
    });
  }
  const rows = await prisma.proformaInvoice.findMany({
    where: where.length ? { AND: where } : undefined,
    orderBy: { id: "desc" },
    take: 1000,
    include: {
      party: { select: { id: true, code: true, name: true } },
      invoice: { select: { id: true, number: true, status: true } },
      quotation: { select: { id: true, number: true } },
      salesOrder: { select: { id: true, number: true } },
      deal: { select: { id: true, number: true } },
      advances: { select: { amount: true, refundedAmount: true, status: true } },
    },
  });
  const out = rows.map((p) => ({
    id: p.id, number: p.number, date: isoDay(p.date), validUntil: isoDay(p.validUntil) || null,
    status: p.status, displayStatus: displayStatus(p, today),
    party: p.party, customerRef: p.customerRef, total: Number(p.total),
    advanceRequestedAmount: p.advanceRequestedAmount === null ? null : Number(p.advanceRequestedAmount),
    advanceReceived: advanceSummary(p.advances).net,
    quotation: p.quotation, salesOrder: p.salesOrder, deal: p.deal, invoice: p.invoice,
  }));
  return ok(out);
}

/* ───────── prefill (new proforma page, GET /proforma-invoices/prefill) ───────── */

export type ProformaPrefillLine = {
  itemId: number | null; description: string; hsnCode: string | null; qty: number; uom: string | null;
  rate: number; discountPct: number; gstRate: number | null;
};
export type ProformaPrefill = {
  partyId: number | null;
  quotationId: number | null;
  salesOrderId: number | null;
  dealId: number | null;
  customerRef: string | null;
  placeOfSupplyStateCode: number | null;
  advanceRequestedPct: number | null;
  advanceRequestedAmount: number | null;
  roundToRupee: boolean;
  paymentInstructions: string | null;
  terms: string | null;
  notes: string | null;
  lines: ProformaPrefillLine[];
  sources: {
    quotation: { id: number; number: string } | null;
    salesOrder: { id: number; number: string; status: string } | null;
    deal: { id: number; number: string; name: string } | null;
    copyFrom: { id: number; number: string } | null;
  };
  /** What the prefill did (shown above the form). */
  notices: string[];
  /** Why the requested source could not be used; the form then opens without it. */
  blocked: string | null;
};

/** Defaults for a new proforma: the last proforma's payment instructions and terms, else house text. */
export async function proformaDefaults(db: DbClient = prisma): Promise<{ paymentInstructions: string; terms: string }> {
  const [lastPay, lastTerms, company] = await Promise.all([
    db.proformaInvoice.findFirst({ where: { paymentInstructions: { not: null } }, orderBy: { id: "desc" }, select: { paymentInstructions: true } }),
    db.proformaInvoice.findFirst({ where: { terms: { not: null } }, orderBy: { id: "desc" }, select: { terms: true } }),
    db.company.findFirst({ select: { name: true } }),
  ]);
  return {
    paymentInstructions: lastPay?.paymentInstructions?.trim() || defaultPaymentInstructions(company?.name),
    terms: lastTerms?.terms?.trim() || DEFAULT_TERMS,
  };
}

export async function buildProformaPrefill(
  src: { quotationId?: number | null; salesOrderId?: number | null; dealId?: number | null; copyFromId?: number | null; partyId?: number | null },
  db: DbClient = prisma,
): Promise<ProformaPrefill> {
  const defaults = await proformaDefaults(db);
  const blank: ProformaPrefill = {
    partyId: null, quotationId: null, salesOrderId: null, dealId: null, customerRef: null, placeOfSupplyStateCode: null,
    advanceRequestedPct: null, advanceRequestedAmount: null, roundToRupee: true,
    paymentInstructions: defaults.paymentInstructions, terms: defaults.terms, notes: null, lines: [],
    sources: { quotation: null, salesOrder: null, deal: null, copyFrom: null }, notices: [], blocked: null,
  };
  const withParty = async (out: ProformaPrefill): Promise<ProformaPrefill> => {
    if (!src.partyId || out.partyId) return out;
    const party = await db.party.findUnique({ where: { id: src.partyId }, select: { id: true, type: true, isActive: true } });
    return party && party.isActive && party.type !== "SUPPLIER" ? { ...out, partyId: party.id } : out;
  };

  if (src.copyFromId) {
    const from = await db.proformaInvoice.findUnique({
      where: { id: src.copyFromId },
      include: { lines: { orderBy: [{ sequence: "asc" }, { id: "asc" }] }, salesOrder: { select: { id: true, number: true, status: true } }, quotation: { select: { id: true, number: true } }, deal: { select: { id: true, number: true, name: true } } },
    });
    if (!from) return withParty({ ...blank, blocked: "The proforma to copy was not found" });
    const notices = [`Copied from ${from.number} — check the rates, quantities and validity before saving.`];
    // The copy keeps the original's quotation / order / deal only while they can still be billed.
    let linked = true;
    if (from.quotationId || from.salesOrderId || from.dealId) {
      try {
        await resolveSources({ quotationId: from.quotationId, salesOrderId: from.salesOrderId, dealId: from.dealId }, from.partyId, db, true);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        linked = false;
        notices.push(`${err.message}, so the copy is not linked to it.`);
      }
    }
    return {
      ...blank,
      partyId: from.partyId,
      quotationId: linked ? from.quotationId : null,
      salesOrderId: linked ? from.salesOrderId : null,
      dealId: linked ? from.dealId : null,
      placeOfSupplyStateCode: from.placeOfSupplyStateCode,
      advanceRequestedPct: from.advanceRequestedPct === null ? null : Number(from.advanceRequestedPct),
      advanceRequestedAmount: from.advanceRequestedPct === null && from.advanceRequestedAmount !== null ? Number(from.advanceRequestedAmount) : null,
      roundToRupee: Number(from.roundOff) !== 0 || Number.isInteger(Number(from.total)),
      paymentInstructions: from.paymentInstructions ?? blank.paymentInstructions,
      terms: from.terms ?? blank.terms,
      notes: from.notes,
      lines: from.lines.map((l) => ({
        itemId: l.itemId, description: l.description, hsnCode: l.hsnCode, qty: Number(l.qty), uom: l.uom,
        rate: Number(l.rate), discountPct: Number(l.discountPct), gstRate: Number(l.gstRate),
      })),
      sources: {
        quotation: linked ? from.quotation : null,
        salesOrder: linked ? from.salesOrder : null,
        deal: linked ? from.deal : null,
        copyFrom: { id: from.id, number: from.number },
      },
      notices,
    };
  }

  const ids: SourceIds = { quotationId: src.quotationId ?? null, salesOrderId: src.salesOrderId ?? null, dealId: src.dealId ?? null };
  if (!ids.quotationId && !ids.salesOrderId && !ids.dealId) return withParty(blank);
  let sources: Sources;
  try {
    sources = await resolveSources(ids, null, db, true);
  } catch (err) {
    if (err instanceof HttpError) return withParty({ ...blank, blocked: err.message });
    throw err;
  }
  const party = sources.partyId
    ? await db.party.findUnique({ where: { id: sources.partyId }, select: { id: true, name: true, type: true, isActive: true } })
    : null;
  if (party && (party.type === "SUPPLIER" || !party.isActive)) {
    return withParty({ ...blank, blocked: `${party.name} is ${party.isActive ? "a supplier" : "inactive"} — it cannot be billed on a proforma` });
  }
  const { lines, notices } = await sourceLines(sources, db);
  const from = sources.salesOrder?.number ?? sources.quotation?.number ?? sources.deal?.number;
  if (sources.deal && !sources.quotation && !sources.salesOrder) notices.unshift(`Customer taken from deal ${sources.deal.number}; it has no quotation yet, so add the lines.`);
  else if (from) notices.unshift(`Prefilled from ${from}${sources.deal ? ` (deal ${sources.deal.number})` : ""} — review the lines, validity and advance before saving.`);
  if (sources.quotation?.salesOrder && sources.salesOrder && sources.salesOrder.id === sources.quotation.salesOrder.id && ids.quotationId && !ids.salesOrderId) {
    notices.push(`${sources.quotation.number} was converted into ${sources.salesOrder.number}, so the proforma is raised against that order.`);
  }
  return {
    ...blank,
    partyId: sources.partyId,
    ...sources.ids,
    notes: sources.deal ? `Deal: ${sources.deal.name}` : null,
    lines,
    sources: {
      quotation: sources.quotation ? { id: sources.quotation.id, number: sources.quotation.number } : null,
      salesOrder: sources.salesOrder ? { id: sources.salesOrder.id, number: sources.salesOrder.number, status: sources.salesOrder.status } : null,
      deal: sources.deal ? { id: sources.deal.id, number: sources.deal.number, name: sources.deal.name } : null,
      copyFrom: null,
    },
    notices,
  };
}

export async function proformaPrefillResponse(sp: URLSearchParams): Promise<Response> {
  return ok(await buildProformaPrefill({
    quotationId: posInt(sp.get("quotationId")),
    salesOrderId: posInt(sp.get("salesOrderId")),
    dealId: posInt(sp.get("dealId")),
    copyFromId: posInt(sp.get("copyFrom")),
    partyId: posInt(sp.get("partyId")),
  }));
}
