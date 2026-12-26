import type { AdvanceDirection, AdvanceStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { businessDay, fmtDate, fmtMoney } from "@/lib/format";
import { ACC, ensureAccounts, postJournal, type JLine } from "@/lib/journal";
import { can } from "@/lib/permissions";
import { OPEN_INVOICE_STATUSES, invoiceOutstanding } from "@/lib/invoice";
import { OPEN_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";
import {
  ACTIONABLE_ADVANCE_STATUSES, ADVANCE_EPS, ADVANCE_NARRATION, ADVANCE_PO_STATUSES, ADVANCE_STATUS_LABELS, CASH_RECEIPT_LIMIT, DIRECTION_META,
  advanceBalance, advanceCashAmount, advanceJournalKey, advanceStatusFor, money2, parseDirection, type AdvanceMode,
} from "@/lib/advances";
import { recalcInvoiceStatus, recalcVendorBillStatus } from "./helpers";
import { resolveLedger } from "./ledgers";

/*
 * Party advances (module "advances", ADV-YY-00001 for both directions).
 *
 * Every advance moves cash through a Payment document on account (no invoice / bill), so party
 * balances and statements built from Payment rows stay right. The journals are posted here,
 * never through autoJournalPayment (that one books Debtors / Creditors, not the advance ledgers).
 *
 *   Receive from a customer (RECEIVED)   Dr Cash / Bank            Cr Advances from Customers (2150)
 *   Pay a supplier (PAID)                Dr Advances to Suppliers (1150)   Cr Cash / Bank
 *   Adjust against a sales invoice       Dr 2150   Cr Sundry Debtors (1100)    + settles the invoice like a receipt
 *   Adjust against a vendor bill         Dr Sundry Creditors (2100)   Cr 1150  + settles the bill like a payment
 *   Refund to the customer               Dr 2150   Cr Cash / Bank   (Payment PAYMENT)
 *   Refund received from the supplier    Dr Cash / Bank   Cr 1150   (Payment RECEIPT)
 *   Cancel (nothing adjusted / refunded) exact reversal of the receipt journal; the Payment is deleted
 *
 * Invoice settlement copies the receipt code: optimistic lock on amountPaid / amountReturned,
 * PaymentAllocation of the advance's Payment, an InvoicePayment with that Payment's date, mode and
 * reference (so statements pair the two), then recalcInvoiceStatus(). Vendor bills: optimistic
 * bump of amountPaid, then recalcVendorBillStatus().
 *
 * GST: no tax on advances received for goods (Notification 66/2017-CT). TDS on supplier advances is
 * the TDS module's job: it records the deduction and calls applyAdvanceTdsTx() (tdsAmount is
 * informational here; amount stays the gross advance and the Payment carries the cash part).
 */

type Tx = Prisma.TransactionClient;

export const ADVANCE_MODE_KEYS = ["BANK", "UPI", "CHEQUE", "CASH"] as const satisfies readonly AdvanceMode[];
const MAX_AMOUNT = 10_000_000_000;

/* ───────── input parsing ───────── */

const txt = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
  .refine((v) => v.length <= max, `must be at most ${max} characters`);
const idOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : -1;
  })
  .refine((v) => v !== -1, "invalid id");
const numOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? null : Number(String(v).replace(/,/g, ""))))
  .refine((v) => v === null || Number.isFinite(v), "must be a number");
function enumOpt<T extends string>(values: readonly [T, ...T[]]) {
  return z.union([z.enum(values), z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body ?? {});
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid request", 422);
  }
  return res.data;
}

const MIN_YEAR = 2000;
const MAX_YEAR = 2099;

/**
 * "YYYY-MM-DD" (or an ISO timestamp starting with it) → UTC midnight of that calendar day, like
 * every date-only document. Other formats are refused: `new Date("12/24/2026")` parses in the
 * server's local time zone and would land on the wrong IST day. Impossible dates are refused too
 * (`new Date("2026-02-30")` silently rolls over to 2 March), and so are typo years (0202, 2206).
 */
export function dayValue(v: string, label: string): Date | null {
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(v);
  if (!m) throw new HttpError(`Enter the ${label} as a date (YYYY-MM-DD)`, 422);
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) {
    throw new HttpError(`Invalid ${label}: ${iso} is not a calendar date`, 422);
  }
  const year = Number(m[1]);
  if (year < MIN_YEAR || year > MAX_YEAR) throw new HttpError(`The ${label} ${iso} is out of range — check the year`, 422);
  return d;
}

const nul = (s: string) => (s ? s : null);
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const has = (body: unknown, key: string) =>
  typeof body === "object" && body !== null && Object.prototype.hasOwnProperty.call(body, key);

function amountOf(v: number | null, label: string): number {
  if (v === null) throw new HttpError(`Enter the ${label}`, 422);
  const a = money2(v);
  if (!(a > 0)) throw new HttpError(`The ${label} must be more than zero`, 422);
  if (a > MAX_AMOUNT) throw new HttpError(`The ${label} is too large`, 422);
  return a;
}

function notFuture(date: Date, today: Date, label: string): void {
  if (dayOf(date) > dayOf(today)) throw new HttpError(`The ${label} cannot be in the future`, 422);
}

function chequeNeedsReference(mode: AdvanceMode, reference: string | null): void {
  if (mode === "CHEQUE" && !reference) throw new HttpError("Enter the cheque number in the reference", 422);
}

const createSchema = z.object({
  direction: txt(20),
  partyId: idOpt,
  date: txt(30),
  amount: numOpt,
  mode: enumOpt(ADVANCE_MODE_KEYS),
  reference: txt(100),
  salesOrderId: idOpt,
  purchaseOrderId: idOpt,
  proformaInvoiceId: idOpt,
  proformaId: idOpt,
  notes: txt(1000),
  // Round 6: the bank / cash ledger (optional; validated against the mode when the advance posts)
  accountId: idOpt,
});

const allocationSchema = z.object({ invoiceId: idOpt, vendorBillId: idOpt, amount: numOpt });

const adjustSchema = z.object({
  date: txt(30),
  notes: txt(500),
  invoiceId: idOpt,
  vendorBillId: idOpt,
  amount: numOpt,
  allocations: z.array(allocationSchema).max(100, "adjust against at most 100 documents at a time").optional(),
});

const refundSchema = z.object({
  date: txt(30),
  amount: numOpt,
  mode: enumOpt(ADVANCE_MODE_KEYS),
  reference: txt(100),
  notes: txt(500),
});

const reasonSchema = z.object({ reason: txt(500) });
const reverseSchema = z.object({ adjustmentId: idOpt, reason: txt(500) });

const updateSchema = z.object({
  reference: txt(100),
  notes: txt(1000),
  salesOrderId: idOpt,
  purchaseOrderId: idOpt,
  proformaInvoiceId: idOpt,
});

export type AdvanceCreateInput = {
  direction: AdvanceDirection;
  partyId: number;
  date: Date;
  amount: number;
  mode: AdvanceMode;
  /** UTR / cheque number / UPI reference. */
  reference: string | null;
  salesOrderId: number | null;
  purchaseOrderId: number | null;
  proformaInvoiceId: number | null;
  notes: string | null;
  /**
   * Round 6 (all optional): the bank / cash ledger the money moved through (default: Cash 1005 for
   * CASH, else Bank 1200), the payment mode stored on the Payment (NEFT, RTGS … map to the advance
   * mode BANK) and the cheque details. An excess over the documents a receipt / payment settles
   * becomes an advance through these (./banking).
   */
  accountId?: number | null;
  paymentMode?: string | null;
  chequeNo?: string | null;
  chequeDate?: Date | null;
};

export type AdvanceAllocationInput = { invoiceId: number | null; vendorBillId: number | null; amount: number };
export type AdvanceAdjustInput = { date: Date | null; notes: string | null; allocations: AdvanceAllocationInput[] };
export type AdvanceRefundInput = { date: Date | null; amount: number; mode: AdvanceMode; reference: string | null; notes: string | null };
export type AdvanceReverseInput = { adjustmentId: number; reason: string };
export type AdvanceCancelInput = { reason: string };

export function parseCreateAdvance(body: unknown, today: Date = businessDay()): AdvanceCreateInput {
  const d = parse(createSchema, body);
  const direction = parseDirection(d.direction);
  if (!direction) throw new HttpError("Choose whether the advance is received from a customer or paid to a supplier", 422);
  if (!d.partyId) throw new HttpError(`Select the ${DIRECTION_META[direction].partyLabel.toLowerCase()}`, 422);
  const date = dayValue(d.date, "advance date") ?? today;
  notFuture(date, today, "advance date");
  const mode = d.mode ?? "BANK";
  const reference = nul(d.reference);
  chequeNeedsReference(mode, reference);
  return {
    direction,
    partyId: d.partyId,
    date,
    amount: amountOf(d.amount, "advance amount"),
    mode,
    reference,
    salesOrderId: d.salesOrderId,
    purchaseOrderId: d.purchaseOrderId,
    proformaInvoiceId: d.proformaInvoiceId ?? d.proformaId,
    notes: nul(d.notes),
    accountId: d.accountId,
  };
}

export function parseAdjustAdvance(body: unknown): AdvanceAdjustInput {
  const d = parse(adjustSchema, body);
  const raw = d.allocations?.length
    ? d.allocations
    : [{ invoiceId: d.invoiceId, vendorBillId: d.vendorBillId, amount: d.amount }];
  const allocations: AdvanceAllocationInput[] = [];
  raw.forEach((r, i) => {
    if (r.amount === null || r.amount === 0) return; // blank rows of the dialog
    const row = raw.length > 1 ? `Row ${i + 1}: ` : "";
    if (r.invoiceId && r.vendorBillId) throw new HttpError(`${row}choose an invoice or a vendor bill, not both`, 422);
    if (!r.invoiceId && !r.vendorBillId) throw new HttpError(`${row}choose the invoice or bill to adjust against`, 422);
    if (r.amount < 0) throw new HttpError(`${row}the amount must be more than zero`, 422);
    allocations.push({ invoiceId: r.invoiceId, vendorBillId: r.vendorBillId, amount: amountOf(r.amount, "amount to adjust") });
  });
  if (!allocations.length) throw new HttpError("Enter the amount to adjust against at least one document", 422);
  return { date: dayValue(d.date, "adjustment date"), notes: nul(d.notes), allocations };
}

export function parseRefundAdvance(body: unknown): AdvanceRefundInput {
  const d = parse(refundSchema, body);
  const mode = d.mode ?? "BANK";
  const reference = nul(d.reference);
  chequeNeedsReference(mode, reference);
  return { date: dayValue(d.date, "refund date"), amount: amountOf(d.amount, "refund amount"), mode, reference, notes: nul(d.notes) };
}

export function parseReverseAdjustment(body: unknown): AdvanceReverseInput {
  const d = parse(reverseSchema, body);
  if (!d.adjustmentId) throw new HttpError("Choose the adjustment to reverse", 422);
  if (!d.reason) throw new HttpError("Enter the reason for reversing the adjustment", 422);
  return { adjustmentId: d.adjustmentId, reason: d.reason };
}

export function parseCancelAdvance(body: unknown): AdvanceCancelInput {
  const d = parse(reasonSchema, body);
  if (!d.reason) throw new HttpError("Enter the reason for cancelling the advance", 422);
  return { reason: d.reason };
}

/* ───────── shared rules ───────── */

export function assertAdvanceAccess(user: SessionUser, action: "read" | "write"): void {
  if (!can(user.role, "advances", action)) {
    throw new HttpError(action === "write" ? "You do not have permission to record party advances" : "You do not have access to party advances", 403);
  }
}

const liquidityAccount = (mode: string) => (mode === "CASH" ? ACC.Cash : ACC.Bank);
const advanceAccountOf = (direction: AdvanceDirection) => (direction === "RECEIVED" ? ACC.CustomerAdvances : ACC.SupplierAdvances);
/** Payment.reference of an advance: always carries the ADV number (statements and search). */
export const advancePaymentReference = (number: string, reference: string | null) => (reference ? `${number} / ${reference}` : number);
const refundPaymentReference = (number: string, reference: string | null) => (reference ? `${number} refund / ${reference}` : `${number} refund`);
const statusWord = (s: string) => s.toLowerCase().replace(/_/g, " ");

function notActionable(adv: { number: string; status: AdvanceStatus }, what: string): HttpError {
  if (adv.status === "CANCELLED") return new HttpError(`Advance ${adv.number} is cancelled`, 409);
  return new HttpError(`Advance ${adv.number} is ${ADVANCE_STATUS_LABELS[adv.status].toLowerCase()} — nothing is left to ${what}`, 409);
}

async function claimAdvance(
  tx: Tx,
  adv: { id: number; number: string; status: AdvanceStatus; adjustedAmount: Prisma.Decimal; refundedAmount: Prisma.Decimal; tdsAmount: Prisma.Decimal },
  data: Prisma.PartyAdvanceUncheckedUpdateManyInput,
): Promise<void> {
  const claim = await tx.partyAdvance.updateMany({
    where: { id: adv.id, status: adv.status, adjustedAmount: adv.adjustedAmount, refundedAmount: adv.refundedAmount, tdsAmount: adv.tdsAmount },
    data,
  });
  if (claim.count !== 1) throw new HttpError(`Advance ${adv.number} changed meanwhile — refresh and try again`, 409);
}

/** Section 269ST: no cash receipt of ₹2,00,000 or more from one person in a day. */
async function assertCashReceiptLimit(tx: Tx, party: { id: number; name: string }, date: Date, adding: number): Promise<void> {
  const start = new Date(`${dayOf(date)}T00:00:00.000Z`);
  const end = new Date(start.getTime() + 86_400_000);
  const agg = await tx.payment.aggregate({
    where: { partyId: party.id, direction: "RECEIPT", mode: "CASH", date: { gte: start, lt: end } },
    _sum: { amount: true },
  });
  const total = money2(Number(agg._sum.amount ?? 0) + adding);
  if (total >= CASH_RECEIPT_LIMIT) {
    throw new HttpError(
      `Cash received from ${party.name} on ${fmtDate(start)} would total ${fmtMoney(total)}. Income-tax law (section 269ST) bars accepting ${fmtMoney(CASH_RECEIPT_LIMIT)} or more in cash from one person in a day — use bank transfer, UPI or cheque.`,
      422,
    );
  }
}

/** Advances (net of refunds) tagged to one order may not exceed the order value. */
async function assertOrderCap(
  tx: Tx,
  where: Prisma.PartyAdvanceWhereInput,
  total: number,
  adding: number,
  label: string,
  excludeId?: number,
): Promise<void> {
  if (!(total > 0)) return;
  const agg = await tx.partyAdvance.aggregate({
    where: { ...where, status: { not: "CANCELLED" }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    _sum: { amount: true, refundedAmount: true },
  });
  const already = money2(Number(agg._sum.amount ?? 0) - Number(agg._sum.refundedAmount ?? 0));
  if (already + adding > total + 0.01) {
    throw new HttpError(
      `Advances against ${label} would total ${fmtMoney(already + adding)}, more than its value of ${fmtMoney(total)}${already > 0 ? ` (${fmtMoney(already)} is already recorded)` : ""}`,
      422,
    );
  }
}

type AdvanceLinks = { salesOrderId: number | null; purchaseOrderId: number | null; proformaInvoiceId: number | null };

/** Validate the order / proforma an advance is tagged to (same party, live document, value cap). */
async function resolveLinks(
  tx: Tx,
  direction: AdvanceDirection,
  partyId: number,
  links: AdvanceLinks,
  adding: number,
  excludeId?: number,
): Promise<AdvanceLinks> {
  if (direction === "RECEIVED" && links.purchaseOrderId) {
    throw new HttpError("A customer advance cannot be linked to a purchase order", 422);
  }
  if (direction === "PAID" && (links.salesOrderId || links.proformaInvoiceId)) {
    throw new HttpError("A supplier advance cannot be linked to a sales order or proforma invoice", 422);
  }
  let salesOrderId = links.salesOrderId;
  if (links.proformaInvoiceId) {
    const pi = await tx.proformaInvoice.findUnique({
      where: { id: links.proformaInvoiceId },
      select: { id: true, number: true, partyId: true, status: true, salesOrderId: true, total: true },
    });
    if (!pi) throw new HttpError("Proforma invoice not found", 404);
    if (pi.partyId !== partyId) throw new HttpError(`Proforma ${pi.number} is for another customer`, 422);
    if (pi.status === "CANCELLED") throw new HttpError(`Proforma ${pi.number} is cancelled`, 409);
    if (salesOrderId && pi.salesOrderId && pi.salesOrderId !== salesOrderId) {
      throw new HttpError(`Proforma ${pi.number} belongs to a different sales order`, 422);
    }
    if (!salesOrderId && pi.salesOrderId) salesOrderId = pi.salesOrderId;
    await assertOrderCap(tx, { proformaInvoiceId: pi.id }, Number(pi.total), adding, `proforma ${pi.number}`, excludeId);
  }
  if (salesOrderId) {
    const so = await tx.salesOrder.findUnique({
      where: { id: salesOrderId },
      select: { id: true, number: true, partyId: true, status: true, total: true },
    });
    if (!so) throw new HttpError("Sales order not found", 404);
    if (so.partyId !== partyId) throw new HttpError(`Sales order ${so.number} is for another customer`, 422);
    if (so.status === "CANCELLED") throw new HttpError(`Sales order ${so.number} is cancelled`, 409);
    await assertOrderCap(tx, { salesOrderId: so.id }, Number(so.total), adding, `sales order ${so.number}`, excludeId);
  }
  if (links.purchaseOrderId) {
    const po = await tx.purchaseOrder.findUnique({
      where: { id: links.purchaseOrderId },
      select: { id: true, number: true, partyId: true, status: true, total: true },
    });
    if (!po) throw new HttpError("Purchase order not found", 404);
    if (po.partyId !== partyId) throw new HttpError(`Purchase order ${po.number} is for another supplier`, 422);
    if (po.status === "CANCELLED" || po.status === "REJECTED") {
      throw new HttpError(`Purchase order ${po.number} is ${statusWord(po.status)}`, 409);
    }
    if (!ADVANCE_PO_STATUSES.includes(po.status)) {
      throw new HttpError(`Approve purchase order ${po.number} before paying an advance against it`, 409);
    }
    await assertOrderCap(tx, { purchaseOrderId: po.id }, Number(po.total), adding, `purchase order ${po.number}`, excludeId);
  }
  return { salesOrderId, purchaseOrderId: links.purchaseOrderId, proformaInvoiceId: links.proformaInvoiceId };
}

/* ───────── create ───────── */

export async function createAdvanceTx(tx: Tx, input: AdvanceCreateInput, user: SessionUser) {
  const meta = DIRECTION_META[input.direction];
  const party = await tx.party.findUnique({
    where: { id: input.partyId },
    select: { id: true, name: true, type: true, isActive: true },
  });
  if (!party) throw new HttpError(`${meta.partyLabel} not found`, 404);
  if (!party.isActive) throw new HttpError(`${party.name} is inactive — reactivate the party first`, 422);
  const allowed = input.direction === "RECEIVED" ? ["CUSTOMER", "BOTH"] : ["SUPPLIER", "BOTH"];
  if (!allowed.includes(party.type)) {
    throw new HttpError(`${party.name} is not a ${meta.partyLabel.toLowerCase()} — pick a ${meta.partyLabel.toLowerCase()} (or a party set up as both)`, 422);
  }
  const links = await resolveLinks(tx, input.direction, party.id, input, input.amount);
  if (input.direction === "RECEIVED" && input.mode === "CASH") {
    await assertCashReceiptLimit(tx, party, input.date, input.amount);
  }

  const advanceAccount = advanceAccountOf(input.direction);
  const paymentMode = input.paymentMode || input.mode;
  // Round 6: a chosen bank / cash ledger (validated against the mode), else the round-2 default.
  const ledger = input.accountId ? await resolveLedger(tx, { accountId: input.accountId, mode: paymentMode }) : null;
  const accountCode = ledger?.code ?? liquidityAccount(input.mode);
  const [, liquidity] = await ensureAccounts([advanceAccount, accountCode], tx);
  const number = await nextNumber("ADV", tx);
  const paymentNumber = await nextNumber("PAY", tx);
  const payment = await tx.payment.create({
    data: {
      number: paymentNumber,
      date: input.date,
      direction: input.direction === "RECEIVED" ? "RECEIPT" : "PAYMENT",
      partyId: party.id,
      amount: input.amount,
      mode: paymentMode,
      reference: advancePaymentReference(number, input.reference),
      notes: `Advance ${number} ${meta.verb} ${party.name} (on account)`,
      accountId: liquidity.id,
      chequeNo: input.chequeNo ?? null,
      chequeDate: input.chequeDate ?? null,
    },
  });
  const lines: JLine[] = input.direction === "RECEIVED"
    ? [
      { accountCode, debit: input.amount, notes: paymentNumber },
      { accountCode: advanceAccount, credit: input.amount, notes: party.name },
    ]
    : [
      { accountCode: advanceAccount, debit: input.amount, notes: party.name },
      { accountCode, credit: input.amount, notes: paymentNumber },
    ];
  const narration = input.direction === "RECEIVED"
    ? ADVANCE_NARRATION.received(number, party.name, paymentMode)
    : ADVANCE_NARRATION.paid(number, party.name, paymentMode);
  const journal = await postJournal(input.date, narration, lines, tx);
  const advance = await tx.partyAdvance.create({
    data: {
      number,
      date: input.date,
      partyId: party.id,
      direction: input.direction,
      mode: input.mode,
      accountCode,
      reference: input.reference,
      amount: input.amount,
      ...links,
      status: "OPEN",
      journalEntryId: journal.id,
      paymentId: payment.id,
      notes: input.notes,
      createdById: user.id,
    },
  });
  await audit(user.email, "CREATE", "PartyAdvance", advance.id, tx);
  return { id: advance.id, number, paymentId: payment.id, paymentNumber, journalNumber: journal.number };
}

/* ───────── adjust against invoices / vendor bills ───────── */

export async function adjustAdvanceTx(tx: Tx, id: number, input: AdvanceAdjustInput, user: SessionUser, today: Date = businessDay()) {
  const adv = await tx.partyAdvance.findUnique({
    where: { id },
    include: { party: { select: { id: true, name: true } }, payment: true },
  });
  if (!adv) throw new HttpError("Advance not found", 404);
  if (!ACTIONABLE_ADVANCE_STATUSES.includes(adv.status)) throw notActionable(adv, "adjust");
  const customer = adv.direction === "RECEIVED";
  if (customer ? input.allocations.some((a) => a.vendorBillId) : input.allocations.some((a) => a.invoiceId)) {
    throw new HttpError(customer ? "A customer advance is adjusted against sales invoices only" : "A supplier advance is adjusted against vendor bills only", 422);
  }

  // One row per document, so duplicate rows cannot bypass the outstanding check.
  const perDoc = new Map<number, number>();
  for (const a of input.allocations) {
    const docId = (customer ? a.invoiceId : a.vendorBillId) as number;
    perDoc.set(docId, money2((perDoc.get(docId) ?? 0) + a.amount));
  }
  const total = money2([...perDoc.values()].reduce((s, v) => s + v, 0));
  const balance = advanceBalance(adv);
  if (total > balance + ADVANCE_EPS) {
    throw new HttpError(`You are adjusting ${fmtMoney(total)} but only ${fmtMoney(balance)} of advance ${adv.number} is unadjusted`, 422);
  }
  const date = input.date ?? today;
  notFuture(date, today, "adjustment date");
  if (dayOf(date) < dayOf(adv.date)) {
    throw new HttpError(`The adjustment date cannot be before the advance date (${fmtDate(adv.date)})`, 422);
  }

  const adjusted = money2(Number(adv.adjustedAmount) + total);
  const status = advanceStatusFor(Number(adv.amount), adjusted, Number(adv.refundedAmount));
  await claimAdvance(tx, adv, { adjustedAmount: adjusted, status });
  await ensureAccounts([advanceAccountOf(adv.direction)], tx);

  const done: { adjustmentId: number; document: string; amount: number; journalNumber: string }[] = [];
  if (customer) {
    const payment = adv.payment;
    if (!payment) throw new HttpError(`Advance ${adv.number} has no receipt document, so it cannot be adjusted`, 409);
    for (const [invoiceId, amount] of perDoc) {
      const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId } });
      if (!inv) throw new HttpError("Invoice not found", 404);
      if (inv.partyId !== adv.partyId) throw new HttpError(`Invoice ${inv.number} belongs to another customer`, 422);
      if (!OPEN_INVOICE_STATUSES.includes(inv.status)) {
        throw new HttpError(`Invoice ${inv.number} is not open for payment (${statusWord(inv.status)})`, 409);
      }
      if (dayOf(date) < dayOf(inv.date)) {
        throw new HttpError(`The adjustment date cannot be before invoice ${inv.number} (${fmtDate(inv.date)})`, 422);
      }
      const outstanding = invoiceOutstanding(inv);
      if (amount > outstanding + 0.01) {
        throw new HttpError(`${fmtMoney(amount)} is more than the ${fmtMoney(outstanding)} outstanding on invoice ${inv.number}`, 422);
      }
      // Settle exactly like a receipt allocation (documents.ts "payments").
      const lock = await tx.salesInvoice.updateMany({
        where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned },
        data: { amountPaid: money2(Number(inv.amountPaid) + amount) },
      });
      if (lock.count !== 1) throw new HttpError(`Invoice ${inv.number} changed concurrently; refresh and retry`, 409);
      const allocation = await tx.paymentAllocation.create({ data: { paymentId: payment.id, invoiceId: inv.id, amount } });
      const invoicePayment = await tx.invoicePayment.create({
        data: {
          invoiceId: inv.id,
          date: payment.date,
          amount,
          mode: payment.mode,
          reference: payment.reference,
          notes: `Adjusted from advance ${adv.number}${input.notes ? ` — ${input.notes}` : ""}`,
        },
      });
      await recalcInvoiceStatus(inv.id, tx);
      // The invoice's own trail records the settlement, as a receipt against it does.
      await audit(user.email, "ADVANCE_ADJUST", "SalesInvoice", inv.id, tx);
      const journal = await postJournal(date, ADVANCE_NARRATION.adjustInvoice(adv.number, inv.number), [
        { accountCode: ACC.CustomerAdvances, debit: amount, notes: adv.party.name },
        { accountCode: ACC.Debtors, credit: amount, notes: inv.number },
      ], tx);
      const row = await tx.advanceAdjustment.create({
        data: {
          advanceId: adv.id,
          date,
          invoiceId: inv.id,
          amount,
          journalEntryId: journal.id,
          paymentAllocationId: allocation.id,
          invoicePaymentId: invoicePayment.id,
          notes: input.notes,
          createdById: user.id,
        },
      });
      done.push({ adjustmentId: row.id, document: inv.number, amount, journalNumber: journal.number });
    }
  } else {
    for (const [vendorBillId, amount] of perDoc) {
      const bill = await tx.vendorBill.findUnique({ where: { id: vendorBillId } });
      if (!bill) throw new HttpError("Vendor bill not found", 404);
      if (bill.partyId !== adv.partyId) throw new HttpError(`Vendor bill ${bill.number} belongs to another supplier`, 422);
      if (!OPEN_VENDOR_BILL_STATUSES.includes(bill.status)) {
        throw new HttpError(`Vendor bill ${bill.number} is not open for payment (${statusWord(bill.status)})`, 409);
      }
      if (dayOf(date) < dayOf(bill.date)) {
        throw new HttpError(`The adjustment date cannot be before vendor bill ${bill.number} (${fmtDate(bill.date)})`, 422);
      }
      const outstanding = vendorBillOutstanding(bill);
      if (amount > outstanding + 0.01) {
        throw new HttpError(`${fmtMoney(amount)} is more than the ${fmtMoney(outstanding)} outstanding on vendor bill ${bill.number}`, 422);
      }
      // Settle exactly like a bill payment (actions.ts "vendor-bills/pay").
      const claim = await tx.vendorBill.updateMany({
        where: { id: bill.id, status: bill.status, amountPaid: bill.amountPaid, amountReturned: bill.amountReturned },
        data: { amountPaid: money2(Number(bill.amountPaid) + amount) },
      });
      if (claim.count !== 1) throw new HttpError(`Vendor bill ${bill.number} changed concurrently; refresh and retry`, 409);
      await recalcVendorBillStatus(bill.id, tx);
      await audit(user.email, "ADVANCE_ADJUST", "VendorBill", bill.id, tx);
      const journal = await postJournal(date, ADVANCE_NARRATION.adjustBill(adv.number, bill.number), [
        { accountCode: ACC.Creditors, debit: amount, notes: bill.number },
        { accountCode: ACC.SupplierAdvances, credit: amount, notes: adv.party.name },
      ], tx);
      const row = await tx.advanceAdjustment.create({
        data: { advanceId: adv.id, date, vendorBillId: bill.id, amount, journalEntryId: journal.id, notes: input.notes, createdById: user.id },
      });
      done.push({ adjustmentId: row.id, document: bill.number, amount, journalNumber: journal.number });
    }
  }
  await audit(user.email, "ADJUST", "PartyAdvance", adv.id, tx);
  return { id: adv.id, number: adv.number, status, adjusted: total, balance: money2(balance - total), adjustments: done };
}

/* ───────── reverse an adjustment ───────── */

export async function reverseAdjustmentTx(tx: Tx, id: number, input: AdvanceReverseInput, user: SessionUser, today: Date = businessDay()) {
  const adv = await tx.partyAdvance.findUnique({ where: { id }, include: { party: { select: { name: true } } } });
  if (!adv) throw new HttpError("Advance not found", 404);
  if (adv.status === "CANCELLED") throw new HttpError(`Advance ${adv.number} is cancelled`, 409);
  const adj = await tx.advanceAdjustment.findUnique({
    where: { id: input.adjustmentId },
    include: { invoice: true, vendorBill: true },
  });
  if (!adj || adj.advanceId !== adv.id) throw new HttpError("Adjustment not found on this advance", 404);
  if (adj.reversedAt) throw new HttpError("This adjustment is already reversed", 409);
  const amount = money2(Number(adj.amount));
  if (Number(adv.adjustedAmount) + ADVANCE_EPS < amount) {
    throw new HttpError(`Advance ${adv.number} shows less adjusted than this adjustment — it cannot be reversed`, 409);
  }

  let journalNumber: string;
  if (adv.direction === "RECEIVED") {
    const inv = adj.invoice;
    if (!inv) throw new HttpError("The invoice of this adjustment no longer exists, so it cannot be reversed", 409);
    if (Number(inv.amountPaid) + ADVANCE_EPS < amount) {
      throw new HttpError(`Invoice ${inv.number} shows less received than this adjustment — it cannot be reversed`, 409);
    }
    const lock = await tx.salesInvoice.updateMany({
      where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned },
      data: { amountPaid: Math.max(0, money2(Number(inv.amountPaid) - amount)) },
    });
    if (lock.count !== 1) throw new HttpError(`Invoice ${inv.number} changed concurrently; refresh and retry`, 409);
    if (adj.invoicePaymentId) await tx.invoicePayment.deleteMany({ where: { id: adj.invoicePaymentId } });
    if (adj.paymentAllocationId) await tx.paymentAllocation.deleteMany({ where: { id: adj.paymentAllocationId } });
    await recalcInvoiceStatus(inv.id, tx);
    await audit(user.email, "ADVANCE_REVERSE", "SalesInvoice", inv.id, tx);
    const journal = await postJournal(today, ADVANCE_NARRATION.reverseInvoice(adv.number, inv.number), [
      { accountCode: ACC.Debtors, debit: amount, notes: inv.number },
      { accountCode: ACC.CustomerAdvances, credit: amount, notes: adv.party.name },
    ], tx);
    journalNumber = journal.number;
  } else {
    const bill = adj.vendorBill;
    if (!bill) throw new HttpError("The vendor bill of this adjustment no longer exists, so it cannot be reversed", 409);
    if (Number(bill.amountPaid) + ADVANCE_EPS < amount) {
      throw new HttpError(`Vendor bill ${bill.number} shows less paid than this adjustment — it cannot be reversed`, 409);
    }
    const claim = await tx.vendorBill.updateMany({
      where: { id: bill.id, status: bill.status, amountPaid: bill.amountPaid, amountReturned: bill.amountReturned },
      data: { amountPaid: Math.max(0, money2(Number(bill.amountPaid) - amount)) },
    });
    if (claim.count !== 1) throw new HttpError(`Vendor bill ${bill.number} changed concurrently; refresh and retry`, 409);
    await recalcVendorBillStatus(bill.id, tx);
    await audit(user.email, "ADVANCE_REVERSE", "VendorBill", bill.id, tx);
    const journal = await postJournal(today, ADVANCE_NARRATION.reverseBill(adv.number, bill.number), [
      { accountCode: ACC.SupplierAdvances, debit: amount, notes: adv.party.name },
      { accountCode: ACC.Creditors, credit: amount, notes: bill.number },
    ], tx);
    journalNumber = journal.number;
  }

  const mark = await tx.advanceAdjustment.updateMany({
    where: { id: adj.id, reversedAt: null },
    data: { reversedAt: new Date(), reversalReason: input.reason },
  });
  if (mark.count !== 1) throw new HttpError("This adjustment was reversed meanwhile", 409);
  const adjusted = Math.max(0, money2(Number(adv.adjustedAmount) - amount));
  const status = advanceStatusFor(Number(adv.amount), adjusted, Number(adv.refundedAmount));
  await claimAdvance(tx, adv, { adjustedAmount: adjusted, status });
  await audit(user.email, "REVERSE_ADJUSTMENT", "PartyAdvance", adv.id, tx);
  return { id: adv.id, number: adv.number, status, reversed: amount, journalNumber };
}

/* ───────── refund ───────── */

/**
 * What can be refunded now: the unadjusted balance, less the TDS recorded on a supplier advance
 * (max(0, balance − tdsAmount)); customer advances carry no TDS, so it is their whole balance.
 */
export function advanceRefundable(a: { direction: AdvanceDirection; status?: AdvanceStatus; amount: Prisma.Decimal | number; adjustedAmount: Prisma.Decimal | number; refundedAmount: Prisma.Decimal | number; tdsAmount: Prisma.Decimal | number }): number {
  if (a.status === "CANCELLED") return 0;
  const balance = advanceBalance(a);
  return a.direction === "PAID" ? Math.max(0, money2(balance - Number(a.tdsAmount))) : balance;
}

export async function refundAdvanceTx(tx: Tx, id: number, input: AdvanceRefundInput, user: SessionUser, today: Date = businessDay()) {
  const adv = await tx.partyAdvance.findUnique({ where: { id }, include: { party: { select: { id: true, name: true } } } });
  if (!adv) throw new HttpError("Advance not found", 404);
  if (!ACTIONABLE_ADVANCE_STATUSES.includes(adv.status)) throw notActionable(adv, "refund");
  const balance = advanceBalance(adv);
  if (input.amount > balance + ADVANCE_EPS) {
    throw new HttpError(`The refund of ${fmtMoney(input.amount)} is more than the unadjusted balance of ${fmtMoney(balance)} on advance ${adv.number}`, 422);
  }
  const customer = adv.direction === "RECEIVED";
  // TDS withheld on a supplier advance is with the government: the supplier can pay back only the
  // cash part. The TDS part is undone by cancelling the TDS deduction (which needs that balance left).
  const cashPart = advanceRefundable(adv);
  if (!customer && input.amount > cashPart + ADVANCE_EPS) {
    throw new HttpError(`Only the cash part (${fmtMoney(cashPart)}) can be refunded — cancel the TDS deduction to reverse the rest`, 422);
  }
  const date = input.date ?? today;
  notFuture(date, today, "refund date");
  if (dayOf(date) < dayOf(adv.date)) {
    throw new HttpError(`The refund date cannot be before the advance date (${fmtDate(adv.date)})`, 422);
  }
  // A supplier refunding the advance is a receipt: the cash limit applies to it too.
  if (!customer && input.mode === "CASH") await assertCashReceiptLimit(tx, adv.party, date, input.amount);

  const refunded = money2(Number(adv.refundedAmount) + input.amount);
  const status = advanceStatusFor(Number(adv.amount), Number(adv.adjustedAmount), refunded);
  await claimAdvance(tx, adv, { refundedAmount: refunded, status });

  const advanceAccount = advanceAccountOf(adv.direction);
  const accountCode = liquidityAccount(input.mode);
  await ensureAccounts([advanceAccount, accountCode], tx);
  const paymentNumber = await nextNumber("PAY", tx);
  const payment = await tx.payment.create({
    data: {
      number: paymentNumber,
      date,
      direction: customer ? "PAYMENT" : "RECEIPT",
      partyId: adv.partyId,
      amount: input.amount,
      mode: input.mode,
      reference: refundPaymentReference(adv.number, input.reference),
      notes: customer ? `Refund of advance ${adv.number} to ${adv.party.name}` : `Refund of advance ${adv.number} from ${adv.party.name}`,
    },
  });
  const lines: JLine[] = customer
    ? [
      { accountCode: advanceAccount, debit: input.amount, notes: adv.party.name },
      { accountCode, credit: input.amount, notes: paymentNumber },
    ]
    : [
      { accountCode, debit: input.amount, notes: paymentNumber },
      { accountCode: advanceAccount, credit: input.amount, notes: adv.party.name },
    ];
  const narration = customer
    ? ADVANCE_NARRATION.refundCustomer(adv.number, adv.party.name, input.mode)
    : ADVANCE_NARRATION.refundSupplier(adv.number, adv.party.name, input.mode);
  const journal = await postJournal(date, narration, lines, tx);
  const refund = await tx.advanceRefund.create({
    data: {
      advanceId: adv.id,
      date,
      amount: input.amount,
      mode: input.mode,
      accountCode,
      reference: input.reference,
      journalEntryId: journal.id,
      paymentId: payment.id,
      notes: input.notes,
      createdById: user.id,
    },
  });
  await audit(user.email, "REFUND", "PartyAdvance", adv.id, tx);
  return { id: adv.id, number: adv.number, status, refundId: refund.id, paymentNumber, journalNumber: journal.number, balance: money2(balance - input.amount) };
}

/* ───────── cancel ───────── */

export async function cancelAdvanceTx(tx: Tx, id: number, input: AdvanceCancelInput, user: SessionUser, today: Date = businessDay()) {
  const adv = await tx.partyAdvance.findUnique({
    where: { id },
    include: {
      journalEntry: { include: { lines: { include: { account: { select: { code: true } } } } } },
      _count: { select: { refunds: true, adjustments: { where: { reversedAt: null } } } },
    },
  });
  if (!adv) throw new HttpError("Advance not found", 404);
  if (adv.status === "CANCELLED") throw new HttpError(`Advance ${adv.number} is already cancelled`, 409);
  const meta = DIRECTION_META[adv.direction];
  if (adv._count.adjustments > 0 || Number(adv.adjustedAmount) > ADVANCE_EPS) {
    throw new HttpError(`Advance ${adv.number} is adjusted against ${meta.docPlural} — reverse those adjustments before cancelling`, 409);
  }
  if (adv._count.refunds > 0 || Number(adv.refundedAmount) > ADVANCE_EPS) {
    throw new HttpError(`Advance ${adv.number} has a refund recorded, so it can no longer be cancelled`, 409);
  }
  const tds = await tx.tdsDeduction.count({ where: { refType: "ADVANCE", refId: adv.id, status: { not: "CANCELLED" } } });
  if (tds > 0 || Number(adv.tdsAmount) > ADVANCE_EPS) {
    throw new HttpError(`TDS was deducted on advance ${adv.number} — cancel the TDS deduction first`, 409);
  }

  await claimAdvance(tx, adv, { status: "CANCELLED", cancelledAt: new Date(), cancelReason: input.reason, paymentId: null });

  // Exact reversal of the receipt / payment journal (swap every debit and credit).
  const original = adv.journalEntry?.lines ?? [];
  const amount = advanceCashAmount(adv);
  const lines: JLine[] = original.length >= 2
    ? original.map((l) => ({ accountCode: l.account.code, debit: Number(l.credit), credit: Number(l.debit), notes: l.notes ?? undefined }))
    : adv.direction === "RECEIVED"
      ? [{ accountCode: ACC.CustomerAdvances, debit: amount }, { accountCode: adv.accountCode, credit: amount }]
      : [{ accountCode: adv.accountCode, debit: amount }, { accountCode: ACC.SupplierAdvances, credit: amount }];
  const journal = await postJournal(today, ADVANCE_NARRATION.cancel(adv.number), lines, tx);

  // The advance's receipt / payment document goes, with anything still pointing at it.
  const leftovers = await tx.advanceAdjustment.findMany({
    where: { advanceId: adv.id, invoicePaymentId: { not: null } },
    select: { invoicePaymentId: true, invoiceId: true },
  });
  for (const row of leftovers) {
    await tx.invoicePayment.deleteMany({ where: { id: row.invoicePaymentId as number } });
    if (row.invoiceId) await recalcInvoiceStatus(row.invoiceId, tx);
  }
  if (adv.paymentId) {
    await tx.paymentAllocation.deleteMany({ where: { paymentId: adv.paymentId } });
    await tx.payment.deleteMany({ where: { id: adv.paymentId } });
  }
  await audit(user.email, "CANCEL", "PartyAdvance", adv.id, tx);
  return { id: adv.id, number: adv.number, status: "CANCELLED" as const, journalNumber: journal.number };
}

/* ───────── edit (reference, notes, order tags) ───────── */

export async function updateAdvanceTx(tx: Tx, id: number, body: Record<string, unknown>, user: SessionUser) {
  const d = parse(updateSchema, body);
  const adv = await tx.partyAdvance.findUnique({
    where: { id },
    include: { adjustments: { where: { reversedAt: null, invoicePaymentId: { not: null } }, select: { invoicePaymentId: true } } },
  });
  if (!adv) throw new HttpError("Advance not found", 404);
  if (adv.status === "CANCELLED") throw new HttpError("A cancelled advance cannot be edited", 409);
  const data: Prisma.PartyAdvanceUncheckedUpdateManyInput = {};
  if (has(body, "notes")) data.notes = nul(d.notes);
  if (has(body, "reference")) {
    const reference = nul(d.reference);
    chequeNeedsReference(adv.mode as AdvanceMode, reference);
    data.reference = reference;
    if (adv.paymentId) {
      // Statements pair the Payment allocation with its InvoicePayment by reference: keep both in step.
      const paymentReference = advancePaymentReference(adv.number, reference);
      await tx.payment.update({ where: { id: adv.paymentId }, data: { reference: paymentReference } });
      const ids = adv.adjustments.map((a) => a.invoicePaymentId).filter((x): x is number => x !== null);
      if (ids.length) await tx.invoicePayment.updateMany({ where: { id: { in: ids } }, data: { reference: paymentReference } });
    }
  }
  if (has(body, "salesOrderId") || has(body, "purchaseOrderId") || has(body, "proformaInvoiceId")) {
    const links = await resolveLinks(tx, adv.direction, adv.partyId, {
      salesOrderId: has(body, "salesOrderId") ? d.salesOrderId : adv.salesOrderId,
      purchaseOrderId: has(body, "purchaseOrderId") ? d.purchaseOrderId : adv.purchaseOrderId,
      proformaInvoiceId: has(body, "proformaInvoiceId") ? d.proformaInvoiceId : adv.proformaInvoiceId,
    }, money2(Number(adv.amount) - Number(adv.refundedAmount)), adv.id);
    Object.assign(data, links);
  }
  if (!Object.keys(data).length) throw new HttpError("Nothing to update", 422);
  await claimAdvance(tx, adv, data);
  await audit(user.email, "UPDATE", "PartyAdvance", adv.id, tx);
  return { id: adv.id, number: adv.number };
}

/* ───────── TDS hooks (called by the TDS module inside its own transaction) ───────── */

/**
 * TDS deducted on a supplier advance: the supplier is credited with the tax withheld too, so the
 * advance grows by `tds` (gross = cash + TDS) and tdsAmount records it. The caller posts its own
 * journal (Dr Advances to Suppliers 1150 / Cr TDS Payable 2240) and its TDS settlement Payment.
 */
export async function applyAdvanceTdsTx(tx: Tx, advanceId: number, tds: number): Promise<void> {
  const amount = money2(tds);
  if (!(amount > 0)) throw new HttpError("The TDS amount must be more than zero", 422);
  const adv = await tx.partyAdvance.findUnique({ where: { id: advanceId } });
  if (!adv) throw new HttpError("Advance not found", 404);
  if (adv.direction !== "PAID") throw new HttpError("TDS is deducted on supplier advances only", 422);
  if (adv.status === "CANCELLED") throw new HttpError(`Advance ${adv.number} is cancelled`, 409);
  const gross = money2(Number(adv.amount) + amount);
  await claimAdvance(tx, adv, {
    amount: gross,
    tdsAmount: money2(Number(adv.tdsAmount) + amount),
    status: advanceStatusFor(gross, Number(adv.adjustedAmount), Number(adv.refundedAmount)),
  });
}

/** Undo applyAdvanceTdsTx() when the TDS deduction is cancelled (needs that much unadjusted balance). */
export async function removeAdvanceTdsTx(tx: Tx, advanceId: number, tds: number): Promise<void> {
  const amount = money2(tds);
  if (!(amount > 0)) throw new HttpError("The TDS amount must be more than zero", 422);
  const adv = await tx.partyAdvance.findUnique({ where: { id: advanceId } });
  if (!adv) throw new HttpError("Advance not found", 404);
  if (Number(adv.tdsAmount) + ADVANCE_EPS < amount) throw new HttpError(`Advance ${adv.number} carries less TDS than that`, 409);
  if (advanceBalance(adv) + ADVANCE_EPS < amount) {
    throw new HttpError(`Advance ${adv.number} is already adjusted or refunded beyond its cash part — reverse an adjustment first`, 409);
  }
  const gross = money2(Number(adv.amount) - amount);
  await claimAdvance(tx, adv, {
    amount: gross,
    tdsAmount: Math.max(0, money2(Number(adv.tdsAmount) - amount)),
    status: advanceStatusFor(gross, Number(adv.adjustedAmount), Number(adv.refundedAmount)),
  });
}

/* ───────── HTTP handlers ───────── */

export async function createAdvance(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertAdvanceAccess(user, "write");
  const input = parseCreateAdvance(body);
  const res = await prisma.$transaction((tx) => createAdvanceTx(tx, input, user));
  return ok(res);
}

export async function advanceAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertAdvanceAccess(user, "write");
  switch (action) {
    case "adjust": {
      const input = parseAdjustAdvance(body);
      return ok(await prisma.$transaction((tx) => adjustAdvanceTx(tx, id, input, user)));
    }
    case "refund": {
      const input = parseRefundAdvance(body);
      return ok(await prisma.$transaction((tx) => refundAdvanceTx(tx, id, input, user)));
    }
    case "cancel": {
      const input = parseCancelAdvance(body);
      return ok(await prisma.$transaction((tx) => cancelAdvanceTx(tx, id, input, user)));
    }
    case "reverse-adjustment": {
      const input = parseReverseAdjustment(body);
      return ok(await prisma.$transaction((tx) => reverseAdjustmentTx(tx, id, input, user)));
    }
    default:
      throw new HttpError(`Unknown advance action "${action}"`, 404);
  }
}

export async function updateAdvance(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertAdvanceAccess(user, "write");
  return ok(await prisma.$transaction((tx) => updateAdvanceTx(tx, id, body, user)));
}

/* ───────── read models (pages and GET routes) ───────── */

const listInclude = {
  party: { select: { id: true, name: true, code: true } },
  salesOrder: { select: { id: true, number: true } },
  purchaseOrder: { select: { id: true, number: true } },
  proformaInvoice: { select: { id: true, number: true } },
  payment: { select: { id: true, number: true } },
} satisfies Prisma.PartyAdvanceInclude;

export type AdvanceListFilter = {
  direction?: AdvanceDirection | null;
  status?: AdvanceStatus | null;
  partyId?: number | null;
  q?: string | null;
  /** Only advances with an unadjusted balance (OPEN / PARTIALLY_ADJUSTED). */
  openOnly?: boolean;
};

export type AdvanceListRow = {
  id: number;
  number: string;
  date: string;
  direction: AdvanceDirection;
  partyId: number;
  party: string;
  partyCode: string;
  mode: string;
  reference: string;
  amount: number;
  adjustedAmount: number;
  refundedAmount: number;
  tdsAmount: number;
  balance: number;
  status: AdvanceStatus;
  against: string;
  paymentNumber: string;
};

export async function listAdvances(filter: AdvanceListFilter = {}, db: DbClient = prisma): Promise<AdvanceListRow[]> {
  const where: Prisma.PartyAdvanceWhereInput = {};
  if (filter.direction) where.direction = filter.direction;
  if (filter.status) where.status = filter.status;
  else if (filter.openOnly) where.status = { in: [...ACTIONABLE_ADVANCE_STATUSES] };
  if (filter.partyId) where.partyId = filter.partyId;
  const q = filter.q?.trim();
  if (q) {
    where.OR = [
      { number: { contains: q } },
      { reference: { contains: q } },
      { party: { name: { contains: q } } },
      { party: { code: { contains: q } } },
    ];
  }
  const rows = await db.partyAdvance.findMany({ where, include: listInclude, orderBy: [{ date: "desc" }, { id: "desc" }], take: 5000 });
  return rows.map((a) => ({
    id: a.id,
    number: a.number,
    date: a.date.toISOString(),
    direction: a.direction,
    partyId: a.partyId,
    party: a.party.name,
    partyCode: a.party.code,
    mode: a.mode,
    reference: a.reference ?? "",
    amount: Number(a.amount),
    adjustedAmount: Number(a.adjustedAmount),
    refundedAmount: Number(a.refundedAmount),
    tdsAmount: Number(a.tdsAmount),
    balance: a.status === "CANCELLED" ? 0 : advanceBalance(a),
    status: a.status,
    against: a.salesOrder?.number ?? a.purchaseOrder?.number ?? a.proformaInvoice?.number ?? "",
    paymentNumber: a.payment?.number ?? "",
  }));
}

export type PartyAdvanceSummaryRow = {
  partyId: number;
  party: string;
  partyCode: string;
  direction: AdvanceDirection;
  openCount: number;
  balance: number;
  /** Outstanding on the party's open invoices (customer) or vendor bills (supplier). */
  openDocuments: number;
  openDocsOutstanding: number;
  /** What can be adjusted right now: the smaller of the two. */
  adjustableNow: number;
};

/** Party-wise unadjusted advance balances, with what the party owes / is owed on open documents. */
export async function advanceSummary(direction?: AdvanceDirection | null, db: DbClient = prisma): Promise<PartyAdvanceSummaryRow[]> {
  const open = await db.partyAdvance.findMany({
    where: { status: { in: [...ACTIONABLE_ADVANCE_STATUSES] }, ...(direction ? { direction } : {}) },
    select: { partyId: true, direction: true, amount: true, adjustedAmount: true, refundedAmount: true, party: { select: { name: true, code: true } } },
  });
  const map = new Map<string, PartyAdvanceSummaryRow>();
  for (const a of open) {
    const key = `${a.direction}|${a.partyId}`;
    const row = map.get(key) ?? {
      partyId: a.partyId, party: a.party.name, partyCode: a.party.code, direction: a.direction,
      openCount: 0, balance: 0, openDocuments: 0, openDocsOutstanding: 0, adjustableNow: 0,
    };
    row.openCount += 1;
    row.balance = money2(row.balance + advanceBalance(a));
    map.set(key, row);
  }
  const rows = [...map.values()];
  const customerIds = rows.filter((r) => r.direction === "RECEIVED").map((r) => r.partyId);
  const supplierIds = rows.filter((r) => r.direction === "PAID").map((r) => r.partyId);
  const [invoices, bills] = await Promise.all([
    customerIds.length
      ? db.salesInvoice.findMany({
        where: { partyId: { in: customerIds }, status: { in: OPEN_INVOICE_STATUSES } },
        select: { partyId: true, total: true, amountPaid: true, amountReturned: true, amountCredited: true },
      })
      : Promise.resolve([]),
    supplierIds.length
      ? db.vendorBill.findMany({
        where: { partyId: { in: supplierIds }, status: { in: OPEN_VENDOR_BILL_STATUSES } },
        select: { partyId: true, total: true, amountPaid: true, amountReturned: true },
      })
      : Promise.resolve([]),
  ]);
  for (const inv of invoices) {
    const row = map.get(`RECEIVED|${inv.partyId}`);
    const out = invoiceOutstanding(inv);
    if (row && out > 0) { row.openDocuments += 1; row.openDocsOutstanding = money2(row.openDocsOutstanding + out); }
  }
  for (const bill of bills) {
    const row = map.get(`PAID|${bill.partyId}`);
    const out = vendorBillOutstanding(bill);
    if (row && out > 0) { row.openDocuments += 1; row.openDocsOutstanding = money2(row.openDocsOutstanding + out); }
  }
  for (const r of rows) r.adjustableNow = money2(Math.min(r.balance, r.openDocsOutstanding));
  return rows.sort((a, b) => b.balance - a.balance || a.party.localeCompare(b.party));
}

export type AdjustTarget = {
  id: number;
  kind: "invoice" | "bill";
  number: string;
  date: string;
  dueDate: string | null;
  status: string;
  total: number;
  outstanding: number;
  /** Raised against the same sales order / purchase order as the advance. */
  sameOrder: boolean;
};

/** Open invoices (customer advance) or vendor bills (supplier advance) of the advance's party. */
export async function adjustTargets(advanceId: number, db: DbClient = prisma) {
  const adv = await db.partyAdvance.findUnique({
    where: { id: advanceId },
    select: {
      id: true, number: true, date: true, direction: true, partyId: true, status: true, salesOrderId: true, purchaseOrderId: true,
      amount: true, adjustedAmount: true, refundedAmount: true, proformaInvoice: { select: { invoiceId: true } },
    },
  });
  if (!adv) return null;
  let targets: AdjustTarget[];
  if (adv.direction === "RECEIVED") {
    const invoices = await db.salesInvoice.findMany({
      where: { partyId: adv.partyId, status: { in: OPEN_INVOICE_STATUSES } },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      select: { id: true, number: true, date: true, dueDate: true, status: true, total: true, amountPaid: true, amountReturned: true, amountCredited: true, salesOrderId: true },
    });
    // The tax invoice a tagged proforma was converted into belongs to the same deal, with or without a sales order.
    const proformaInvoiceId = adv.proformaInvoice?.invoiceId ?? null;
    targets = invoices.map((inv) => ({
      id: inv.id, kind: "invoice" as const, number: inv.number, date: inv.date.toISOString(), dueDate: inv.dueDate?.toISOString() ?? null,
      status: inv.status, total: Number(inv.total), outstanding: invoiceOutstanding(inv),
      sameOrder: Boolean((adv.salesOrderId && inv.salesOrderId === adv.salesOrderId) || (proformaInvoiceId && inv.id === proformaInvoiceId)),
    }));
  } else {
    const bills = await db.vendorBill.findMany({
      where: { partyId: adv.partyId, status: { in: OPEN_VENDOR_BILL_STATUSES } },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      select: { id: true, number: true, date: true, dueDate: true, status: true, total: true, amountPaid: true, amountReturned: true, grn: { select: { poId: true } } },
    });
    targets = bills.map((b) => ({
      id: b.id, kind: "bill" as const, number: b.number, date: b.date.toISOString(), dueDate: b.dueDate?.toISOString() ?? null,
      status: b.status, total: Number(b.total), outstanding: vendorBillOutstanding(b),
      sameOrder: Boolean(adv.purchaseOrderId && b.grn?.poId === adv.purchaseOrderId),
    }));
  }
  return {
    advance: { id: adv.id, number: adv.number, direction: adv.direction, status: adv.status, date: adv.date.toISOString() },
    balance: adv.status === "CANCELLED" ? 0 : advanceBalance(adv),
    targets: targets.filter((t) => t.outstanding > 0),
  };
}

export type LinkableOrder = {
  id: number;
  kind: "SO" | "PO" | "PI";
  number: string;
  date: string;
  status: string;
  total: number;
  /** Advances already recorded against it, net of refunds. */
  advanced: number;
  /** Advance the proforma asked for (proforma only). */
  requested: number | null;
  salesOrderId: number | null;
};

/** What the new-advance form shows for a party: open advances, open documents and orders to tag. */
export async function partyAdvanceContext(direction: AdvanceDirection, partyId: number, db: DbClient = prisma) {
  const party = await db.party.findUnique({
    where: { id: partyId },
    select: { id: true, name: true, code: true, type: true, isActive: true, panNo: true, tdsApplicable: true, tdsSection: true },
  });
  if (!party) return null;
  const open = await db.partyAdvance.findMany({
    where: { partyId, direction, status: { in: [...ACTIONABLE_ADVANCE_STATUSES] } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: { id: true, number: true, date: true, amount: true, adjustedAmount: true, refundedAmount: true },
  });
  let openDocs = 0;
  let openDocsOutstanding = 0;
  const orders: LinkableOrder[] = [];
  // Advances (net of refunds) already tagged to each order, in one query instead of one per order.
  // An order only ever carries advances of its own party (resolveLinks), so the party filter is exact.
  const tagged = await db.partyAdvance.findMany({
    where: {
      partyId,
      status: { not: "CANCELLED" },
      OR: [{ salesOrderId: { not: null } }, { proformaInvoiceId: { not: null } }, { purchaseOrderId: { not: null } }],
    },
    select: { salesOrderId: true, proformaInvoiceId: true, purchaseOrderId: true, amount: true, refundedAmount: true },
  });
  const totals = { SO: new Map<number, number>(), PI: new Map<number, number>(), PO: new Map<number, number>() };
  const add = (map: Map<number, number>, id: number | null, net: number) => {
    if (id) map.set(id, money2((map.get(id) ?? 0) + net));
  };
  for (const t of tagged) {
    const net = Number(t.amount) - Number(t.refundedAmount);
    add(totals.SO, t.salesOrderId, net);
    add(totals.PI, t.proformaInvoiceId, net);
    add(totals.PO, t.purchaseOrderId, net);
  }
  const advancedOn = (kind: keyof typeof totals, id: number) => totals[kind].get(id) ?? 0;
  if (direction === "RECEIVED") {
    const invoices = await db.salesInvoice.findMany({
      where: { partyId, status: { in: OPEN_INVOICE_STATUSES } },
      select: { total: true, amountPaid: true, amountReturned: true, amountCredited: true },
    });
    for (const inv of invoices) {
      const out = invoiceOutstanding(inv);
      if (out > 0) { openDocs += 1; openDocsOutstanding = money2(openDocsOutstanding + out); }
    }
    const sos = await db.salesOrder.findMany({
      where: { partyId, status: { notIn: ["CANCELLED", "COMPLETED"] } },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      take: 100,
      select: { id: true, number: true, date: true, status: true, total: true },
    });
    for (const so of sos) {
      orders.push({
        id: so.id, kind: "SO", number: so.number, date: so.date.toISOString(), status: so.status, total: Number(so.total),
        advanced: advancedOn("SO", so.id), requested: null, salesOrderId: null,
      });
    }
    const pis = await db.proformaInvoice.findMany({
      where: { partyId, status: { not: "CANCELLED" } },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      take: 100,
      select: { id: true, number: true, date: true, status: true, total: true, advanceRequestedAmount: true, salesOrderId: true },
    });
    for (const pi of pis) {
      orders.push({
        id: pi.id, kind: "PI", number: pi.number, date: pi.date.toISOString(), status: pi.status, total: Number(pi.total),
        advanced: advancedOn("PI", pi.id),
        requested: pi.advanceRequestedAmount === null ? null : Number(pi.advanceRequestedAmount),
        salesOrderId: pi.salesOrderId,
      });
    }
  } else {
    const bills = await db.vendorBill.findMany({
      where: { partyId, status: { in: OPEN_VENDOR_BILL_STATUSES } },
      select: { total: true, amountPaid: true, amountReturned: true },
    });
    for (const b of bills) {
      const out = vendorBillOutstanding(b);
      if (out > 0) { openDocs += 1; openDocsOutstanding = money2(openDocsOutstanding + out); }
    }
    const pos = await db.purchaseOrder.findMany({
      where: { partyId, status: { in: [...ADVANCE_PO_STATUSES] } },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      take: 100,
      select: { id: true, number: true, date: true, status: true, total: true },
    });
    for (const po of pos) {
      orders.push({
        id: po.id, kind: "PO", number: po.number, date: po.date.toISOString(), status: po.status, total: Number(po.total),
        advanced: advancedOn("PO", po.id), requested: null, salesOrderId: null,
      });
    }
  }
  return {
    party: { ...party },
    openAdvances: open.map((a) => ({ id: a.id, number: a.number, date: a.date.toISOString(), balance: advanceBalance(a) })),
    openBalance: money2(open.reduce((s, a) => s + advanceBalance(a), 0)),
    openDocs,
    openDocsOutstanding,
    orders,
  };
}

export type AdvanceContext = NonNullable<Awaited<ReturnType<typeof partyAdvanceContext>>>;

const detailInclude = {
  party: {
    select: {
      id: true, name: true, code: true, type: true, gstin: true, panNo: true, city: true,
      addressLine: true, pincode: true, tdsApplicable: true, tdsSection: true,
    },
  },
  salesOrder: { select: { id: true, number: true, status: true, total: true, date: true } },
  purchaseOrder: { select: { id: true, number: true, status: true, total: true, date: true } },
  proformaInvoice: { select: { id: true, number: true, status: true, total: true, advanceRequestedAmount: true } },
  payment: { select: { id: true, number: true, date: true, amount: true, mode: true, reference: true, direction: true } },
  journalEntry: { select: { id: true, number: true } },
  adjustments: {
    orderBy: [{ date: "asc" }, { id: "asc" }],
    include: {
      invoice: { select: { id: true, number: true, date: true, status: true, total: true } },
      vendorBill: { select: { id: true, number: true, date: true, status: true, total: true } },
      journalEntry: { select: { id: true, number: true } },
    },
  },
  refunds: {
    orderBy: [{ date: "asc" }, { id: "asc" }],
    include: { payment: { select: { id: true, number: true } }, journalEntry: { select: { id: true, number: true } } },
  },
} satisfies Prisma.PartyAdvanceInclude;

/** One advance with its adjustments, refunds, journals, TDS rows and audit history (JSON-safe). */
export async function loadAdvance(id: number, db: DbClient = prisma) {
  const a = await db.partyAdvance.findUnique({ where: { id }, include: detailInclude });
  if (!a) return null;
  const [tds, history] = await Promise.all([
    db.tdsDeduction.findMany({
      where: { refType: "ADVANCE", refId: a.id },
      orderBy: { id: "asc" },
      select: {
        id: true, number: true, date: true, amount: true, baseAmount: true, rate: true, status: true, journalEntryId: true,
        section: { select: { code: true } }, challan: { select: { number: true } },
      },
    }),
    db.auditLog.findMany({ where: { entity: "PartyAdvance", entityId: a.id }, orderBy: { id: "desc" }, take: 50 }),
  ]);
  // The advance's own journals, its adjustments' and refunds', and the TDS deductions' (reversals carry the advance key).
  const journalIds = [
    a.journalEntryId, ...a.adjustments.map((x) => x.journalEntryId), ...a.refunds.map((x) => x.journalEntryId), ...tds.map((t) => t.journalEntryId),
  ].filter((x): x is number => typeof x === "number");
  const journals = await db.journalEntry.findMany({
    where: { OR: [{ id: { in: journalIds } }, { narration: { contains: advanceJournalKey(a.number) } }] },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    include: { lines: { orderBy: { id: "asc" }, include: { account: { select: { code: true, name: true } } } } },
  });
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  return {
    id: a.id,
    number: a.number,
    date: a.date.toISOString(),
    direction: a.direction,
    status: a.status,
    mode: a.mode,
    accountCode: a.accountCode,
    reference: a.reference,
    notes: a.notes,
    amount: Number(a.amount),
    adjustedAmount: Number(a.adjustedAmount),
    refundedAmount: Number(a.refundedAmount),
    tdsAmount: Number(a.tdsAmount),
    cashAmount: advanceCashAmount(a),
    balance: a.status === "CANCELLED" ? 0 : advanceBalance(a),
    /** What a refund may return now (supplier advances: the balance less the TDS part). */
    refundable: advanceRefundable(a),
    cancelledAt: iso(a.cancelledAt),
    cancelReason: a.cancelReason,
    createdAt: a.createdAt.toISOString(),
    party: a.party,
    salesOrder: a.salesOrder ? { ...a.salesOrder, total: Number(a.salesOrder.total), date: a.salesOrder.date.toISOString() } : null,
    purchaseOrder: a.purchaseOrder ? { ...a.purchaseOrder, total: Number(a.purchaseOrder.total), date: a.purchaseOrder.date.toISOString() } : null,
    proformaInvoice: a.proformaInvoice
      ? { ...a.proformaInvoice, total: Number(a.proformaInvoice.total), advanceRequestedAmount: a.proformaInvoice.advanceRequestedAmount === null ? null : Number(a.proformaInvoice.advanceRequestedAmount) }
      : null,
    payment: a.payment ? { ...a.payment, date: a.payment.date.toISOString(), amount: Number(a.payment.amount) } : null,
    journalEntry: a.journalEntry,
    adjustments: a.adjustments.map((x) => ({
      id: x.id,
      date: x.date.toISOString(),
      amount: Number(x.amount),
      document: x.invoice
        ? { kind: "invoice" as const, id: x.invoice.id, number: x.invoice.number, status: x.invoice.status, total: Number(x.invoice.total) }
        : x.vendorBill
          ? { kind: "bill" as const, id: x.vendorBill.id, number: x.vendorBill.number, status: x.vendorBill.status, total: Number(x.vendorBill.total) }
          : null,
      journal: x.journalEntry,
      reversedAt: iso(x.reversedAt),
      reversalReason: x.reversalReason,
      notes: x.notes,
    })),
    refunds: a.refunds.map((r) => ({
      id: r.id,
      date: r.date.toISOString(),
      amount: Number(r.amount),
      mode: r.mode,
      accountCode: r.accountCode,
      reference: r.reference,
      notes: r.notes,
      payment: r.payment,
      journal: r.journalEntry,
    })),
    journals: journals.map((j) => ({
      id: j.id,
      number: j.number,
      date: j.date.toISOString(),
      narration: j.narration ?? "",
      totalDebit: Number(j.totalDebit),
      totalCredit: Number(j.totalCredit),
      lines: j.lines.map((l) => ({ id: l.id, code: l.account.code, account: l.account.name, debit: Number(l.debit), credit: Number(l.credit), notes: l.notes })),
    })),
    tds: tds.map((t) => ({
      id: t.id, number: t.number, date: t.date.toISOString(), amount: Number(t.amount), baseAmount: Number(t.baseAmount),
      rate: Number(t.rate), status: t.status, section: t.section.code, challanNo: t.challan?.number ?? null,
    })),
    history: history.map((h) => ({ id: h.id, action: h.action, user: h.userEmail ?? "", at: h.createdAt.toISOString() })),
  };
}

export type LoadedAdvance = NonNullable<Awaited<ReturnType<typeof loadAdvance>>>;
