import type { Prisma, VendorBill } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, num, ok, optionalStr, posInt } from "@/lib/api";
import { allocateDocNumber, nextNumber } from "@/lib/numbering";
import { autoJournalPayment } from "@/lib/journal";
import { paymentModeSchema } from "@/lib/validation";
import { invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";
import { OPEN_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";
import { advanceModeOf } from "@/lib/banking";
import { fmtMoney } from "@/lib/format";
import { r2, recalcInvoiceStatus, recalcVendorBillStatus } from "./helpers";
import { parseBankFields, resolveLedger, type BankFields } from "./ledgers";
import { createAdvanceTx } from "./advances";

/**
 * Round 6 · receipts and payments (POST /payments through createDoc, POST /vendor-bills/:id/pay,
 * POST /invoices/:id/payments).
 *
 *  - Every receipt / payment names the bank or cash ledger it moved through (Payment.accountId):
 *    the chosen active ledger (cash ledgers for CASH, bank ledgers otherwise), else the round-1
 *    default (Cash 1005 for CASH, Bank 1200). Cheque number / date and bank charges ride along; the
 *    journal is autoJournalPayment (bank charges to 5720 Bank Charges).
 *  - A receipt allocates to open invoices of its customer (PaymentAllocation.invoiceId), a supplier
 *    payment to open posted bills of its supplier (PaymentAllocation.vendorBillId): each allocation
 *    is at most the document's outstanding, documents of another party are refused, and each one is
 *    settled exactly like the single-document flows (optimistic lock, recalc of the status).
 *  - The amount over the allocations becomes a party advance (customer advance for a receipt,
 *    supplier advance for a payment) through createAdvanceTx: its own ADV number, Payment and
 *    journal (Dr ledger / Cr 2150, or Dr 1150 / Cr ledger), so the advance can later be adjusted or
 *    refunded like any other. The receipt / payment itself carries the allocated amount.
 *  - A receipt / payment without allocations stays on account (round-1 behaviour).
 */

type Tx = Prisma.TransactionClient;

type Allocation = { invoiceId: number | null; vendorBillId: number | null; amount: number };

function parseAllocations(body: Record<string, unknown>): Allocation[] {
  const raw = Array.isArray(body.allocations) ? body.allocations : [];
  const rows = raw
    .filter((x): x is Record<string, unknown> => isRecord(x))
    .map((x) => ({ invoiceId: posInt(x.invoiceId), vendorBillId: posInt(x.vendorBillId), amount: r2(num(x.amount)) }));
  if (rows.some((x) => x.invoiceId && x.vendorBillId)) throw new HttpError("An allocation names an invoice or a vendor bill, not both", 422);
  return rows.filter((x) => (x.invoiceId || x.vendorBillId) && x.amount > 0);
}

const noteWith = (existing: string | null | undefined, line: string) => (existing ? `${existing}\n${line}` : line).slice(0, 1000);

/* ───────── vendor-bill settlement (single bill and multi-bill payments) ───────── */

/**
 * Settle `amount` of an open posted bill like a payment: open status, at most the outstanding,
 * optimistic bump of amountPaid. The caller records the Payment / allocation and then calls
 * recalcVendorBillStatus(). `partyId` (multi-bill payments) refuses another supplier's bill; `tag`
 * prefixes the refusals with the bill number when several bills are paid at once.
 */
export async function settleVendorBillTx(
  tx: Tx,
  billId: number,
  amount: number,
  opts: { partyId?: number | null; tag?: boolean } = {},
): Promise<VendorBill> {
  const vb = await tx.vendorBill.findUnique({ where: { id: billId } });
  if (!vb) throw new HttpError(opts.tag ? `Vendor bill #${billId} not found` : "Vendor bill not found", 404);
  const label = opts.tag ? `${vb.number}: ` : "";
  if (opts.partyId && vb.partyId !== opts.partyId) throw new HttpError(`Vendor bill ${vb.number} belongs to another party`, 400);
  if (!OPEN_VENDOR_BILL_STATUSES.includes(vb.status)) {
    throw new HttpError(`${label}Only open posted bills can be paid`, 409);
  }
  const outstanding = vendorBillOutstanding(vb);
  if (amount > outstanding + 0.01) {
    throw new HttpError(
      opts.tag
        ? `Allocation exceeds outstanding on ${vb.number}: outstanding ${outstanding.toFixed(2)}, allocated ${amount.toFixed(2)}`
        : `Pay amount exceeds outstanding ${outstanding.toFixed(2)}`,
      400,
    );
  }
  const claim = await tx.vendorBill.updateMany({
    where: { id: vb.id, status: vb.status, amountPaid: vb.amountPaid, amountReturned: vb.amountReturned },
    data: { amountPaid: r2(Number(vb.amountPaid) + amount) },
  });
  if (claim.count !== 1) throw new HttpError(`${opts.tag ? `Vendor bill ${vb.number}` : "Vendor bill"} changed concurrently; refresh and retry`, 409);
  return vb;
}

/** Settle `amount` of an open invoice like a receipt (lock, PaymentAllocation / InvoicePayment written by the caller). */
async function settleInvoiceTx(tx: Tx, inv: { id: number; number: string; amountPaid: Prisma.Decimal; amountReturned: Prisma.Decimal }, amount: number) {
  const lock = await tx.salesInvoice.updateMany({
    where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned },
    data: { amountPaid: r2(Number(inv.amountPaid) + amount) },
  });
  if (lock.count !== 1) throw new HttpError(`Invoice ${inv.number} changed concurrently; refresh and retry`, 409);
}

function assertCharges(bank: BankFields, direction: "RECEIPT" | "PAYMENT", amount: number) {
  if (bank.bankCharges > 0 && direction === "RECEIPT" && bank.bankCharges >= amount) {
    throw new HttpError("Bank charges must be less than the amount received", 422);
  }
}

/* ───────── POST /payments (createDoc "payments") ───────── */

export type PaymentCreated = {
  id: number;
  number: string;
  amount: number;
  advance: { id: number; number: string; paymentId: number; paymentNumber: string; amount: number } | null;
};

/**
 * Receipt (direction RECEIPT, default) or payment (PAYMENT): on account, against one invoice
 * (`invoiceId`, round 1) or allocated across documents (`allocations`: [{ invoiceId | vendorBillId,
 * amount }]). `amount` may exceed the allocations: the excess becomes a party advance. Optional
 * `accountId` (bank / cash ledger), `chequeNo`, `chequeDate`, `bankCharges`.
 */
export async function createPaymentTx(tx: Tx, body: Record<string, unknown>, user: SessionUser): Promise<PaymentCreated> {
  const direction = body.direction === "PAYMENT" ? "PAYMENT" : "RECEIPT";
  const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "BANK");
  if (!modeParsed.success) throw new HttpError("Invalid payment mode", 400);
  const mode = modeParsed.data;
  const date = dateOf(body.date);
  const partyId = posInt(body.partyId);
  const invoiceId = posInt(body.invoiceId);
  const allocations = parseAllocations(body);
  const invoiceAllocs = allocations.filter((a) => a.invoiceId);
  const billAllocs = allocations.filter((a) => a.vendorBillId);
  if (invoiceAllocs.length && billAllocs.length) throw new HttpError("A payment settles invoices or vendor bills, not both", 422);
  const allocTotal = r2(allocations.reduce((s, x) => s + x.amount, 0));
  const rawAmount = r2(num(body.amount));
  const amount = rawAmount > 0 ? rawAmount : allocTotal;
  if (amount <= 0) throw new HttpError("Payment amount must be greater than 0", 400);
  if (allocations.length > 0 && rawAmount > 0 && rawAmount < allocTotal - 0.01) {
    throw new HttpError(`Payment amount (${rawAmount.toFixed(2)}) is less than the sum of the allocations (${allocTotal.toFixed(2)})`, 400);
  }
  const excess = allocations.length ? r2(amount - allocTotal) : 0;
  const docAmount = allocations.length ? allocTotal : amount;
  const bank = parseBankFields(body, mode);
  assertCharges(bank, direction, docAmount);
  const reference = optionalStr(body.reference);

  let resolvedPartyId = partyId;
  if (invoiceId) {
    if (direction !== "RECEIPT") throw new HttpError("Sales invoice payments apply only to customer receipts", 400);
    const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId } });
    if (!inv) throw new HttpError("Invoice not found", 404);
    if (!OPEN_INVOICE_STATUSES.includes(inv.status)) throw new HttpError("Invoice is not payable", 409);
    resolvedPartyId = inv.partyId;
  }
  if (invoiceAllocs.length && direction !== "RECEIPT") {
    throw new HttpError("Sales invoice allocations apply only to customer receipts", 400);
  }
  if (billAllocs.length && direction !== "PAYMENT") {
    throw new HttpError("Vendor bill allocations apply only to supplier payments", 400);
  }
  if (!resolvedPartyId && billAllocs.length) {
    const first = await tx.vendorBill.findUnique({ where: { id: billAllocs[0].vendorBillId as number }, select: { partyId: true } });
    resolvedPartyId = first?.partyId ?? null;
  }
  if (!resolvedPartyId) throw new HttpError("Select a party", 400);

  const ledger = await resolveLedger(tx, { accountId: bank.accountId, mode });
  const number = await allocateDocNumber("PAY", tx, {
    manual: body.number, role: user.role,
    exists: async (n) => !!(await tx.payment.findUnique({ where: { number: n }, select: { id: true } })),
  });
  const created = await tx.payment.create({
    data: {
      number,
      date,
      direction,
      partyId: resolvedPartyId,
      invoiceId: allocations.length ? null : invoiceId,
      amount: docAmount,
      mode,
      reference,
      notes: optionalStr(body.notes),
      accountId: ledger.id,
      chequeNo: bank.chequeNo,
      chequeDate: bank.chequeDate,
      bankCharges: bank.bankCharges,
    },
  });

  if (invoiceAllocs.length) {
    // Aggregate per invoiceId so duplicate rows in one request cannot bypass overpayment guard
    const perInvoice = new Map<number, number>();
    for (const al of invoiceAllocs) perInvoice.set(al.invoiceId as number, r2((perInvoice.get(al.invoiceId as number) ?? 0) + al.amount));
    for (const [invId, totalAlloc] of perInvoice) {
      const inv = await tx.salesInvoice.findUnique({ where: { id: invId } });
      if (!inv || !OPEN_INVOICE_STATUSES.includes(inv.status)) throw new HttpError(`Invoice #${invId} is not payable`, 409);
      if (inv.partyId !== resolvedPartyId) throw new HttpError(`Invoice ${inv.number} belongs to another party`, 400);
      const outstanding = invoiceOutstanding(inv);
      if (totalAlloc > outstanding + 0.01) {
        throw new HttpError(
          `Allocation exceeds outstanding on ${inv.number}: outstanding ${outstanding.toFixed(2)}, allocated ${totalAlloc.toFixed(2)}`,
          400,
        );
      }
      await settleInvoiceTx(tx, inv, totalAlloc);
      await tx.paymentAllocation.create({ data: { paymentId: created.id, invoiceId: inv.id, amount: totalAlloc } });
      await tx.invoicePayment.create({ data: { invoiceId: inv.id, date, amount: totalAlloc, mode, reference } });
      await recalcInvoiceStatus(inv.id, tx);
    }
  } else if (billAllocs.length) {
    const perBill = new Map<number, number>();
    for (const al of billAllocs) perBill.set(al.vendorBillId as number, r2((perBill.get(al.vendorBillId as number) ?? 0) + al.amount));
    for (const [billId, totalAlloc] of perBill) {
      const vb = await settleVendorBillTx(tx, billId, totalAlloc, { partyId: resolvedPartyId, tag: true });
      await tx.paymentAllocation.create({ data: { paymentId: created.id, vendorBillId: vb.id, amount: totalAlloc } });
      await recalcVendorBillStatus(vb.id, tx);
      await audit(user.email, "PAY", "VendorBill", vb.id, tx);
    }
  } else if (invoiceId) {
    const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId } });
    if (!inv) throw new HttpError("Invoice not found", 404);
    const outstanding = invoiceOutstanding(inv);
    if (amount > outstanding + 0.01) {
      throw new HttpError(`Payment exceeds outstanding ${outstanding.toFixed(2)} on ${inv.number}`, 400);
    }
    await settleInvoiceTx(tx, inv, amount);
    await tx.invoicePayment.create({ data: { invoiceId, date, amount, mode, reference } });
    await recalcInvoiceStatus(invoiceId, tx);
  }

  // Always journal cash/bank movement (including unallocated on-account payments/receipts)
  await autoJournalPayment({ number, date, direction, amount: docAmount, mode, accountCode: ledger.code, bankCharges: bank.bankCharges }, tx);

  let advance: PaymentCreated["advance"] = null;
  if (excess > 0.005) {
    const receipt = direction === "RECEIPT";
    const made = await createAdvanceTx(tx, {
      direction: receipt ? "RECEIVED" : "PAID",
      partyId: resolvedPartyId,
      date,
      amount: excess,
      mode: advanceModeOf(mode),
      paymentMode: mode,
      reference: bank.chequeNo ?? reference,
      salesOrderId: null,
      purchaseOrderId: null,
      proformaInvoiceId: null,
      notes: `Excess of ${receipt ? "receipt" : "payment"} ${number} over the ${receipt ? "invoices" : "vendor bills"} it settles`,
      accountId: bank.accountId,
      chequeNo: bank.chequeNo,
      chequeDate: bank.chequeDate,
    }, user);
    advance = { id: made.id, number: made.number, paymentId: made.paymentId, paymentNumber: made.paymentNumber, amount: excess };
    await tx.payment.update({
      where: { id: created.id },
      data: { notes: noteWith(created.notes, `Excess ${fmtMoney(excess)} recorded as ${receipt ? "customer" : "supplier"} advance ${made.number} (${made.paymentNumber})`) },
    });
  }
  await audit(user.email, "CREATE", "Payment", created.id, tx, {
    userId: user.id,
    details: { direction, mode, amount: docAmount, ledger: ledger.code, bankCharges: bank.bankCharges, allocations: allocations.length, advance: advance?.number ?? null },
  });
  return { id: created.id, number, amount: docAmount, advance };
}

export async function createPayment(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const doc = await prisma.$transaction((tx) => createPaymentTx(tx, body, user));
  return ok(doc);
}

/* ───────── POST /vendor-bills/:id/pay ───────── */

/** Pay one posted bill (Payment.vendorBillId, the round-1 shape); ledger, cheque and bank charges optional. */
export async function payVendorBill(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const amount = r2(num(body.amount));
  if (amount <= 0) return bad("Pay amount must be positive");
  const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "BANK");
  if (!modeParsed.success) return bad("Invalid payment mode");
  const mode = modeParsed.data;
  const payDate = dateOf(body.date);
  const bank = parseBankFields(body, mode);

  const paymentId = await prisma.$transaction(async (tx) => {
    const vb = await settleVendorBillTx(tx, id, amount);
    const ledger = await resolveLedger(tx, { accountId: bank.accountId, mode });
    const number = await nextNumber("PAY", tx);
    const payment = await tx.payment.create({
      data: {
        number,
        date: payDate,
        direction: "PAYMENT",
        partyId: vb.partyId,
        vendorBillId: vb.id,
        amount,
        mode,
        reference: optionalStr(body.reference),
        notes: optionalStr(body.notes) ?? `Vendor bill ${vb.number}`,
        accountId: ledger.id,
        chequeNo: bank.chequeNo,
        chequeDate: bank.chequeDate,
        bankCharges: bank.bankCharges,
      },
    });
    await autoJournalPayment({ number, date: payDate, direction: "PAYMENT", amount, mode, accountCode: ledger.code, bankCharges: bank.bankCharges }, tx);
    await recalcVendorBillStatus(id, tx);
    await audit(user.email, "PAY", "VendorBill", id, tx);
    return payment.id;
  });
  return ok({ id, paymentId });
}

/* ───────── POST /invoices/:id/payments ───────── */

/** Receive against one invoice (at most its outstanding); ledger, cheque and bank charges optional. */
export async function receiveInvoicePayment(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const amount = r2(num(body.amount));
  if (amount <= 0) return bad("Payment amount must be greater than 0");
  const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "BANK");
  if (!modeParsed.success) return bad("Invalid payment mode");
  const mode = modeParsed.data;
  const payDate = dateOf(body.date);
  const bank = parseBankFields(body, mode);
  assertCharges(bank, "RECEIPT", amount);

  const pay = await prisma.$transaction(async (tx) => {
    const inv = await tx.salesInvoice.findUnique({ where: { id } });
    if (!inv) throw new HttpError("Invoice not found", 404);
    if (!OPEN_INVOICE_STATUSES.includes(inv.status)) {
      throw new HttpError("Invoice is not payable", 409);
    }
    const outstanding = invoiceOutstanding(inv);
    if (amount > outstanding + 0.01) {
      throw new HttpError(`Payment exceeds outstanding balance (${outstanding.toFixed(2)})`, 400);
    }
    const lock = await tx.salesInvoice.updateMany({
      where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned },
      data: { amountPaid: r2(Number(inv.amountPaid) + amount) },
    });
    if (lock.count !== 1) throw new HttpError("Invoice changed concurrently; refresh and retry", 409);
    const ledger = await resolveLedger(tx, { accountId: bank.accountId, mode });
    const number = await nextNumber("PAY", tx);
    const created = await tx.payment.create({
      data: {
        number,
        date: payDate,
        direction: "RECEIPT",
        partyId: inv.partyId,
        invoiceId: inv.id,
        amount,
        mode,
        reference: optionalStr(body.reference),
        notes: optionalStr(body.notes),
        accountId: ledger.id,
        chequeNo: bank.chequeNo,
        chequeDate: bank.chequeDate,
        bankCharges: bank.bankCharges,
      },
    });
    await tx.invoicePayment.create({
      data: { invoiceId: inv.id, date: payDate, amount, mode, reference: optionalStr(body.reference) },
    });
    await autoJournalPayment({ number, date: payDate, direction: "RECEIPT", amount, mode, accountCode: ledger.code, bankCharges: bank.bankCharges }, tx);
    await recalcInvoiceStatus(inv.id, tx);
    await audit(user.email, "PAYMENT", "SalesInvoice", inv.id, tx);
    return created;
  });
  return ok({ id: pay.id });
}

/* ───────── read models ───────── */

/** Journal narration prefix of a receipt / payment posted by autoJournalPayment. */
export const paymentJournalKey = (number: string) => `Payment ${number} (`;

/** An invoice or vendor bill a receipt / payment settles, with the amount it settles. */
export type PaymentDocument = {
  kind: "invoice" | "bill";
  id: number;
  number: string;
  date: Date;
  total: number;
  amount: number;
  /** TDS deducted on the bill (informational, not part of the payment). */
  tds: number;
  supplierInvoiceNo: string | null;
};

/** One receipt / payment with its party, ledger, allocations, settled documents, journal and links. */
export async function loadPayment(id: number, db: DbClient = prisma) {
  const p = await db.payment.findUnique({
    where: { id },
    include: {
      party: { select: { id: true, code: true, name: true, gstin: true, panNo: true, addressLine: true, city: true, pincode: true, type: true } },
      invoice: { select: { id: true, number: true, date: true, total: true } },
      vendorBill: { select: { id: true, number: true, date: true, total: true, supplierInvoiceNo: true, tdsAmount: true } },
      account: { select: { id: true, code: true, name: true, bankName: true, bankAccountNo: true, bankIfsc: true, bankBranch: true, isBank: true, isCash: true } },
      allocations: {
        orderBy: { id: "asc" },
        include: {
          invoice: { select: { id: true, number: true, date: true, total: true } },
          vendorBill: { select: { id: true, number: true, date: true, total: true, supplierInvoiceNo: true, tdsAmount: true } },
          advanceAdjustment: { select: { id: true, advanceId: true } },
        },
      },
      partyAdvance: { select: { id: true, number: true, direction: true, journalEntryId: true, status: true } },
      advanceRefund: { select: { id: true, advanceId: true, journalEntryId: true, advance: { select: { number: true } } } },
      tdsDeduction: { select: { id: true, number: true, journalEntryId: true, refType: true } },
    },
  });
  if (!p) return null;
  const journalId = p.partyAdvance?.journalEntryId ?? p.advanceRefund?.journalEntryId ?? p.tdsDeduction?.journalEntryId ?? null;
  const journal = journalId
    ? await db.journalEntry.findUnique({ where: { id: journalId }, select: { id: true, number: true } })
    : await db.journalEntry.findFirst({ where: { narration: { startsWith: paymentJournalKey(p.number) } }, orderBy: { id: "asc" }, select: { id: true, number: true } });
  // An excess recorded as an advance: the advance whose notes name this payment.
  const excessAdvance = await db.partyAdvance.findFirst({
    where: { notes: { contains: `${p.direction === "RECEIPT" ? "receipt" : "payment"} ${p.number} over` } },
    select: { id: true, number: true, amount: true, payment: { select: { id: true, number: true } } },
  });
  const documents: PaymentDocument[] = [];
  if (p.invoice) {
    documents.push({ kind: "invoice", id: p.invoice.id, number: p.invoice.number, date: p.invoice.date, total: Number(p.invoice.total), amount: Number(p.amount), tds: 0, supplierInvoiceNo: null });
  }
  if (p.vendorBill) {
    documents.push({ kind: "bill", id: p.vendorBill.id, number: p.vendorBill.number, date: p.vendorBill.date, total: Number(p.vendorBill.total), amount: Number(p.amount), tds: Number(p.vendorBill.tdsAmount), supplierInvoiceNo: p.vendorBill.supplierInvoiceNo });
  }
  for (const a of p.allocations) {
    if (a.invoice) {
      documents.push({ kind: "invoice", id: a.invoice.id, number: a.invoice.number, date: a.invoice.date, total: Number(a.invoice.total), amount: Number(a.amount), tds: 0, supplierInvoiceNo: null });
    } else if (a.vendorBill) {
      documents.push({ kind: "bill", id: a.vendorBill.id, number: a.vendorBill.number, date: a.vendorBill.date, total: Number(a.vendorBill.total), amount: Number(a.amount), tds: Number(a.vendorBill.tdsAmount), supplierInvoiceNo: a.vendorBill.supplierInvoiceNo });
    }
  }
  return {
    ...p,
    amountNum: Number(p.amount),
    bankChargesNum: Number(p.bankCharges),
    documents,
    allocatedTotal: r2(documents.reduce((s, d) => s + d.amount, 0)),
    journal,
    excessAdvance: excessAdvance ? { id: excessAdvance.id, number: excessAdvance.number, amount: Number(excessAdvance.amount), payment: excessAdvance.payment } : null,
  };
}

export type LoadedPayment = NonNullable<Awaited<ReturnType<typeof loadPayment>>>;
