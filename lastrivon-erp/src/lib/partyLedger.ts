import type { DbClient } from "./db";
import { advanceBalance } from "./advances";
import { businessDay, todayISO } from "./format";
import { OPEN_INVOICE_STATUSES, POSTED_INVOICE_STATUSES, invoiceAgeDays, invoiceOutstanding } from "./invoice";
import { OPEN_VENDOR_BILL_STATUSES, POSTED_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "./vendorBill";

export type PartyLedgerRow = {
  date: Date;
  ref: string;
  kind: "receipt";
  debit: 0;
  credit: number;
  invoiceId?: number;
};

type LegacyInvoicePayment = {
  id: number;
  invoiceId: number;
  date: Date;
  amount: unknown;
  mode: string;
  reference?: string | null;
};

type LedgerInvoice = {
  id: number;
  number: string;
  payments: LegacyInvoicePayment[];
};

/**
 * Links of a Payment to the party-advance documents (all optional, so callers that load plain
 * payments keep compiling): the advance whose own receipt / payment it is, the advance refund it
 * records, and the TDS deduction it settles.
 */
export type PaymentAdvanceLinks = {
  partyAdvance?: { direction: string; status?: string | null; amount: unknown; adjustedAmount: unknown; refundedAmount: unknown } | null;
  advanceRefund?: { advance: { direction: string } } | null;
  tdsDeduction?: { refType: string } | null;
};

type LedgerReceipt = PaymentAdvanceLinks & {
  id: number;
  number: string;
  date: Date;
  amount: unknown;
  mode: string;
  reference?: string | null;
  invoiceId?: number | null;
  invoice?: { id: number; number: string } | null;
  // Receipt allocations always name an invoice; vendor-bill allocations (payments) carry null here.
  allocations?: {
    invoiceId: number | null;
    amount: unknown;
    invoice: { id: number; number: string } | null;
  }[];
};

const money = (value: unknown) => Math.round(Number(value) * 100) / 100;

/** Payment.mode of the settlement documents the TDS module writes. */
const TDS_PAYMENT_MODE = "TDS";

/** Direction of the advance a payment belongs to (its own receipt / payment or a refund), else null. */
export function paymentAdvanceDirection(p: {
  partyAdvance?: { direction: string } | null;
  advanceRefund?: { advance: { direction: string } } | null;
}): string | null {
  return p.partyAdvance?.direction ?? p.advanceRefund?.advance.direction ?? null;
}

/**
 * The part of an on-account payment that is still unapplied. The receipt / payment document of an
 * advance counts only the advance's balance (amount − adjusted − refunded, so adjustments and refunds
 * are not counted twice); the TDS settlement of a deduction on an advance counts nothing, because the
 * TDS is already inside the advance's gross amount. Anything else counts `onAccount`.
 */
function unappliedPart(p: PaymentAdvanceLinks & { mode: string }, onAccount: number): number {
  const adv = p.partyAdvance;
  if (adv) {
    if (adv.status === "CANCELLED") return 0;
    return advanceBalance({ amount: Number(adv.amount), adjustedAmount: Number(adv.adjustedAmount), refundedAmount: Number(adv.refundedAmount) });
  }
  if (p.mode === TDS_PAYMENT_MODE && p.tdsDeduction?.refType === "ADVANCE") return 0;
  return Math.max(0, onAccount);
}
const referenceKey = (value?: string | null) => (value ?? "").trim();
/**
 * Pairing key of a receipt (allocation) and its InvoicePayment projection: invoice, IST calendar
 * day, amount, mode and reference. The day, not the exact timestamp: rows written by scripts or older
 * code carry slightly different times of day for the same receipt, and must still pair.
 */
const paymentKey = (
  invoiceId: number,
  date: Date,
  amount: unknown,
  mode: string,
  reference?: string | null,
) => `${invoiceId}|${todayISO(date)}|${money(amount).toFixed(2)}|${mode}|${referenceKey(reference)}`;

/**
 * Build receipts from Payment + PaymentAllocation exactly once. InvoicePayment is
 * a legacy projection written alongside Payment; only unmatched historical rows
 * are used as a fallback so old records remain visible without double counting.
 * Each canonical receipt pairs with at most one projection row.
 * The part of a receipt not allocated to any invoice (e.g. a customer advance only
 * partly adjusted) stays on the statement as an "unallocated" on-account line.
 */
export function buildPartyLedgerReceiptRows(
  invoices: LedgerInvoice[],
  receipts: LedgerReceipt[],
): { rows: PartyLedgerRow[]; unappliedCredits: number; canonicalPaymentKeys: Set<string> } {
  const rows: PartyLedgerRow[] = [];
  const canonicalPaymentKeys = new Set<string>();
  /** How many canonical receipts carry each key (each one absorbs one projection row). */
  const unpaired = new Map<string, number>();
  const addCanonical = (key: string) => {
    canonicalPaymentKeys.add(key);
    unpaired.set(key, (unpaired.get(key) ?? 0) + 1);
  };
  let unappliedCredits = 0;

  for (const payment of receipts) {
    const allocations = (payment.allocations ?? []).flatMap((a) =>
      a.invoiceId != null && a.invoice ? [{ ...a, invoiceId: a.invoiceId, invoice: a.invoice }] : []);
    if (allocations.length) {
      let allocated = 0;
      for (const allocation of allocations) {
        const key = paymentKey(allocation.invoiceId, payment.date, allocation.amount, payment.mode, payment.reference);
        addCanonical(key);
        rows.push({
          date: payment.date,
          ref: `Receipt ${allocation.invoice.number} · ${payment.number} (${payment.mode})`,
          kind: "receipt",
          debit: 0,
          credit: money(allocation.amount),
          invoiceId: allocation.invoiceId,
        });
        allocated = money(allocated + money(allocation.amount));
      }
      const rest = money(money(payment.amount) - allocated);
      if (rest > 0.005) {
        rows.push({
          date: payment.date,
          ref: `On-account receipt ${payment.number} (${payment.mode}) · unallocated`,
          kind: "receipt",
          debit: 0,
          credit: rest,
        });
      }
      unappliedCredits = money(unappliedCredits + unappliedPart(payment, rest > 0.005 ? rest : 0));
    } else if (payment.invoiceId && payment.invoice) {
      const key = paymentKey(payment.invoiceId, payment.date, payment.amount, payment.mode, payment.reference);
      addCanonical(key);
      rows.push({
        date: payment.date,
        ref: `Receipt ${payment.invoice.number} · ${payment.number} (${payment.mode})`,
        kind: "receipt",
        debit: 0,
        credit: money(payment.amount),
        invoiceId: payment.invoiceId,
      });
    } else {
      unappliedCredits = money(unappliedCredits + unappliedPart(payment, money(payment.amount)));
      rows.push({
        date: payment.date,
        ref: `On-account receipt ${payment.number} (${payment.mode})${payment.reference ? ` · ${payment.reference}` : ""}`,
        kind: "receipt",
        debit: 0,
        credit: money(payment.amount),
      });
    }
  }

  for (const invoice of invoices) {
    for (const payment of invoice.payments) {
      const key = paymentKey(invoice.id, payment.date, payment.amount, payment.mode, payment.reference);
      const left = unpaired.get(key) ?? 0;
      if (left > 0) {
        unpaired.set(key, left - 1);
        continue;
      }
      rows.push({
        date: payment.date,
        ref: `Legacy receipt ${invoice.number} (${payment.mode})${payment.reference ? ` · ${payment.reference}` : ""}`,
        kind: "receipt",
        debit: 0,
        credit: money(payment.amount),
        invoiceId: invoice.id,
      });
    }
  }

  return { rows, unappliedCredits, canonicalPaymentKeys };
}

/* ───────────────────────── Party statements ─────────────────────────
 * One party can carry two ledgers: the customer side (receivable, Dr − Cr) and
 * the supplier side (payable, Cr − Dr). `buildPartyStatement` lists one side line
 * by line; `computePartyBalances` returns the same closing figures for many
 * parties with a handful of grouped queries (party list, Party 360 KPIs).
 * Everything here takes the database client as an argument, so this module stays
 * free of runtime Prisma imports.
 */

export type LedgerSide = "CUSTOMER" | "SUPPLIER";

const CUSTOMER_NOTE_REFS = ["INVOICE", "SALES_RETURN"];
const SUPPLIER_NOTE_REFS = ["VENDOR_BILL", "PURCHASE_RETURN", "JOBWORK", "GRN"];

/** Ledger a credit/debit note adjusts (mirrors resolveNoteSide; legacy rows have no stored side). */
export function noteLedgerSide(note: { side?: string | null; refType: string }, partyType: string): LedgerSide {
  if (note.side === "CUSTOMER" || note.side === "SUPPLIER") return note.side;
  if (CUSTOMER_NOTE_REFS.includes(note.refType)) return "CUSTOMER";
  if (SUPPLIER_NOTE_REFS.includes(note.refType)) return "SUPPLIER";
  return partyType === "SUPPLIER" ? "SUPPLIER" : "CUSTOMER";
}

/**
 * Customer-only / supplier-only parties keep every payment on their one ledger (refunds included).
 * A party set up as BOTH books a payment by its direction, except the receipt / payment and the
 * refunds of a party advance (`advanceDirection` = PartyAdvance.direction): those stay on the
 * advance's ledger, so a refund paid back to a customer stays on the customer side (RECEIVED →
 * CUSTOMER) and a refund received from a supplier on the supplier side (PAID → SUPPLIER).
 */
export function paymentLedgerSide(direction: string, partyType: string, advanceDirection?: string | null): LedgerSide {
  if (partyType === "CUSTOMER") return "CUSTOMER";
  if (partyType === "SUPPLIER") return "SUPPLIER";
  if (advanceDirection === "RECEIVED") return "CUSTOMER";
  if (advanceDirection === "PAID") return "SUPPLIER";
  return direction === "RECEIPT" ? "CUSTOMER" : "SUPPLIER";
}

/** Opening balance: DR is a receivable, CR a payable; a BOTH party books it on that side. */
export function openingLedgerSide(partyType: string, openingType: string | null | undefined): LedgerSide {
  if (partyType === "CUSTOMER") return "CUSTOMER";
  if (partyType === "SUPPLIER") return "SUPPLIER";
  return String(openingType ?? "DR").toUpperCase() === "CR" ? "SUPPLIER" : "CUSTOMER";
}

export function ledgerSidesOf(partyType: string): LedgerSide[] {
  if (partyType === "SUPPLIER") return ["SUPPLIER"];
  if (partyType === "BOTH") return ["CUSTOMER", "SUPPLIER"];
  return ["CUSTOMER"];
}

/** "Dr" / "Cr" for a side-natural balance (+ = receivable on the customer side, payable on the supplier side). */
export function drCrOf(side: LedgerSide, balance: number): "Dr" | "Cr" {
  if (side === "CUSTOMER") return balance >= 0 ? "Dr" : "Cr";
  return balance >= 0 ? "Cr" : "Dr";
}

export type StatementKind =
  | "opening" | "brought_forward" | "invoice" | "receipt" | "refund" | "sales_return"
  | "credit_note" | "debit_note" | "bill" | "payment" | "purchase_return";

export type StatementEntry = { date: Date; ref: string; kind: StatementKind; debit: number; credit: number; href?: string };
export type StatementLine = StatementEntry & { balance: number };

export type AgingBuckets = { current: number; d30: number; d60: number; d90: number; d90p: number };

export type PartyStatement = {
  side: LedgerSide;
  lines: StatementLine[];
  totalDebit: number;
  totalCredit: number;
  /** Side-natural closing balance: + = receivable (customer side) / payable (supplier side). */
  closing: number;
  /** On-account receipts / payments not tied to an invoice or bill. */
  unapplied: number;
  /** Open invoices (customer side) or open bills (supplier side) by age past the due date. */
  aging: AgingBuckets;
  openDocs: number;
  overdue: number;
};

type StatementParty = { id: number; type: string; openingBalance: unknown; openingBalanceType: string | null };

const KIND_RANK: Record<StatementKind, number> = {
  brought_forward: 0, opening: 0, invoice: 1, bill: 1, debit_note: 2, credit_note: 2, sales_return: 3, purchase_return: 3,
  receipt: 4, payment: 4, refund: 4,
};

function emptyAging(): AgingBuckets {
  return { current: 0, d30: 0, d60: 0, d90: 0, d90p: 0 };
}

function addAging(b: AgingBuckets, open: number, days: number) {
  if (days <= 0) b.current = money(b.current + open);
  else if (days <= 30) b.d30 = money(b.d30 + open);
  else if (days <= 60) b.d60 = money(b.d60 + open);
  else if (days <= 90) b.d90 = money(b.d90 + open);
  else b.d90p = money(b.d90p + open);
}

/**
 * Line-by-line statement of one side of a party's account. With `from`, earlier lines fold
 * into a "Balance brought forward" line; with `to`, later lines are left out (the aging and
 * open-document figures always describe today's open items).
 */
export async function buildPartyStatement(
  db: DbClient,
  party: StatementParty,
  side: LedgerSide,
  opts: { from?: Date | null; to?: Date | null; asOf?: Date } = {},
): Promise<PartyStatement> {
  const asOf = opts.asOf ?? new Date();
  const partyId = party.id;
  const entries: StatementEntry[] = [];
  const aging = emptyAging();
  let unapplied = 0;
  let openDocs = 0;

  const opening = money(party.openingBalance);
  if (opening > 0 && openingLedgerSide(party.type, party.openingBalanceType) === side) {
    const dr = String(party.openingBalanceType ?? "DR").toUpperCase() !== "CR";
    entries.push({ date: new Date(0), ref: "Opening balance", kind: "opening", debit: dr ? opening : 0, credit: dr ? 0 : opening });
  }

  const notes = await db.creditDebitNote.findMany({
    where: { partyId, status: "POSTED", salesReturnId: null, purchaseReturnId: null },
    orderBy: { date: "asc" },
  });
  const sideNotes = notes.filter((n) => noteLedgerSide(n, party.type) === side);

  // One query: the payments with their allocations and their party-advance / TDS links.
  const payments = await db.payment.findMany({
    where: { partyId },
    include: {
      invoice: { select: { id: true, number: true } },
      vendorBill: { select: { id: true, number: true } },
      allocations: { include: { invoice: { select: { id: true, number: true } }, vendorBill: { select: { id: true, number: true } } } },
      partyAdvance: { select: { direction: true, status: true, amount: true, adjustedAmount: true, refundedAmount: true } },
      advanceRefund: { select: { advance: { select: { direction: true } } } },
      tdsDeduction: { select: { refType: true } },
    },
    orderBy: { date: "asc" },
  });
  const sidePayments = payments.filter((p) => paymentLedgerSide(p.direction, party.type, paymentAdvanceDirection(p)) === side);

  if (side === "CUSTOMER") {
    const [invoices, salesReturns] = await Promise.all([
      db.salesInvoice.findMany({ where: { partyId, status: { in: POSTED_INVOICE_STATUSES } }, include: { payments: true }, orderBy: { date: "asc" } }),
      db.salesReturn.findMany({ where: { partyId, status: "PROCESSED" }, orderBy: { date: "asc" } }),
    ]);
    for (const inv of invoices) {
      entries.push({ date: inv.date, ref: `Invoice ${inv.number}`, kind: "invoice", debit: money(inv.total), credit: 0, href: `/invoices/${inv.id}` });
      if (OPEN_INVOICE_STATUSES.includes(inv.status)) {
        const open = invoiceOutstanding(inv);
        if (open > 0.01) {
          openDocs += 1;
          addAging(aging, open, invoiceAgeDays(inv, asOf));
        }
      }
    }
    const receipts = buildPartyLedgerReceiptRows(invoices, sidePayments.filter((p) => p.direction === "RECEIPT"));
    unapplied = receipts.unappliedCredits;
    for (const r of receipts.rows) {
      entries.push({ date: r.date, ref: r.ref, kind: "receipt", debit: 0, credit: r.credit, href: r.invoiceId ? `/invoices/${r.invoiceId}` : undefined });
    }
    for (const p of sidePayments.filter((x) => x.direction === "PAYMENT")) {
      entries.push({ date: p.date, ref: `Refund paid ${p.number} (${p.mode})${p.reference ? ` · ${p.reference}` : ""}`, kind: "refund", debit: money(p.amount), credit: 0 });
    }
    for (const sr of salesReturns) {
      entries.push({ date: sr.date, ref: `Sales return ${sr.number}`, kind: "sales_return", debit: 0, credit: money(sr.total), href: `/sales-returns/${sr.id}` });
    }
    for (const n of sideNotes) {
      const ref = `${n.kind === "CREDIT" ? "Credit" : "Debit"} note ${n.number}${n.refNo ? ` · ${n.refNo}` : ""}`;
      entries.push(n.kind === "CREDIT"
        ? { date: n.date, ref, kind: "credit_note", debit: 0, credit: money(n.amount), href: "/credit-notes" }
        : { date: n.date, ref, kind: "debit_note", debit: money(n.amount), credit: 0, href: "/credit-notes" });
    }
  } else {
    const [bills, purchaseReturns] = await Promise.all([
      db.vendorBill.findMany({ where: { partyId, status: { in: POSTED_VENDOR_BILL_STATUSES } }, orderBy: { date: "asc" } }),
      db.purchaseReturn.findMany({ where: { partyId, status: "PROCESSED", vendorBillId: { not: null }, billedNet: false }, orderBy: { date: "asc" } }),
    ]);
    for (const b of bills) {
      entries.push({ date: b.date, ref: `Vendor bill ${b.number}`, kind: "bill", debit: 0, credit: money(b.total), href: `/vendor-bills/${b.id}` });
      if (OPEN_VENDOR_BILL_STATUSES.includes(b.status)) {
        const open = vendorBillOutstanding(b);
        if (open > 0.01) {
          openDocs += 1;
          addAging(aging, open, invoiceAgeDays(b, asOf));
        }
      }
    }
    for (const p of sidePayments) {
      // Round 6: one payment may settle several bills through its allocations (vendorBillId rows).
      const billAllocs = p.allocations.flatMap((x) => (x.vendorBill ? [{ amount: money(x.amount), bill: x.vendorBill }] : []));
      const billAllocated = money(billAllocs.reduce((s, x) => s + x.amount, 0));
      const against = p.vendorBill ? ` · ${p.vendorBill.number}` : billAllocs.length ? ` · ${billAllocs.map((x) => x.bill.number).join(", ")}` : "";
      if (p.direction === "PAYMENT") {
        if (!p.vendorBillId) unapplied = money(unapplied + unappliedPart(p, money(p.amount) - billAllocated));
        const applied = Boolean(p.vendorBillId) || billAllocs.length > 0;
        const label = applied ? "Payment" : p.mode === TDS_PAYMENT_MODE && p.tdsDeduction?.refType === "ADVANCE" ? "TDS on advance" : "On-account payment";
        const href = p.vendorBillId ? `/vendor-bills/${p.vendorBillId}` : billAllocs.length ? `/payments/${p.id}` : undefined;
        entries.push({
          date: p.date, ref: `${label} ${p.number} (${p.mode})${against}${p.reference ? ` · ${p.reference}` : ""}`,
          kind: "payment", debit: money(p.amount), credit: 0, href,
        });
      } else {
        entries.push({ date: p.date, ref: `Refund received ${p.number} (${p.mode})${p.reference ? ` · ${p.reference}` : ""}`, kind: "refund", debit: 0, credit: money(p.amount) });
      }
    }
    for (const r of purchaseReturns) {
      entries.push({ date: r.date, ref: `Purchase return ${r.number}`, kind: "purchase_return", debit: money(r.total), credit: 0, href: `/purchase-returns/${r.id}` });
    }
    for (const n of sideNotes) {
      // Supplier side: a CREDIT note debits Creditors (payable falls); a DEBIT note credits it.
      const ref = `${n.kind === "CREDIT" ? "Credit" : "Debit"} note ${n.number}${n.refNo ? ` · ${n.refNo}` : ""}`;
      entries.push(n.kind === "CREDIT"
        ? { date: n.date, ref, kind: "credit_note", debit: money(n.amount), credit: 0, href: "/credit-notes" }
        : { date: n.date, ref, kind: "debit_note", debit: 0, credit: money(n.amount), href: "/credit-notes" });
    }
  }

  entries.sort((a, b) => a.date.getTime() - b.date.getTime() || KIND_RANK[a.kind] - KIND_RANK[b.kind]);

  const sign = side === "CUSTOMER" ? 1 : -1;
  const lines: StatementLine[] = [];
  let balance = 0;
  let totalDebit = 0;
  let totalCredit = 0;
  const from = opts.from ? opts.from.getTime() : null;
  const to = opts.to ? opts.to.getTime() : null;
  let bfDebit = 0;
  let bfCredit = 0;
  let hasBf = false;
  for (const e of entries) {
    const t = e.date.getTime();
    if (to !== null && t > to && e.kind !== "opening") continue;
    balance = money(balance + sign * (e.debit - e.credit));
    if (from !== null && (t < from || e.kind === "opening")) {
      bfDebit = money(bfDebit + e.debit);
      bfCredit = money(bfCredit + e.credit);
      hasBf = true;
      continue;
    }
    totalDebit = money(totalDebit + e.debit);
    totalCredit = money(totalCredit + e.credit);
    lines.push({ ...e, balance });
  }
  if (hasBf) {
    const net = money(bfDebit - bfCredit);
    const bfLine: StatementLine = {
      date: new Date(from as number), ref: "Balance brought forward", kind: "brought_forward",
      debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0, balance: money(sign * net),
    };
    totalDebit = money(totalDebit + bfLine.debit);
    totalCredit = money(totalCredit + bfLine.credit);
    lines.unshift(bfLine);
  }
  const overdue = money(aging.d30 + aging.d60 + aging.d90 + aging.d90p);
  return { side, lines, totalDebit, totalCredit, closing: balance, unapplied, aging, openDocs, overdue };
}

export type PartyBalance = {
  /** Customer-side balance (+ = they owe us). */
  receivable: number;
  /** Supplier-side balance (+ = we owe them). */
  payable: number;
  /** Whole account, + = Dr (net receivable), − = Cr (net payable). */
  net: number;
  /** Open invoices past their due date (outstanding amount). */
  overdue: number;
  openInvoices: number;
  openBills: number;
};

type BalanceParty = { id: number; type: string; openingBalance: unknown; openingBalanceType: string | null };

/** Closing balances for many parties at once, consistent with buildPartyStatement. */
export async function computePartyBalances(db: DbClient, parties: BalanceParty[], asOf: Date = new Date()): Promise<Map<number, PartyBalance>> {
  const out = new Map<number, PartyBalance>();
  if (!parties.length) return out;
  const ids = parties.map((p) => p.id);
  const byId = new Map(parties.map((p) => [p.id, p]));
  // Small lists (one party, a filtered page) filter in SQL; the full list groups everything.
  const small = ids.length <= 500;
  const partyFilter = small ? { partyId: { in: ids } } : {};
  const paymentWhere = small ? { partyId: { in: ids } } : { partyId: { not: null } };
  const today = businessDay(asOf);
  // BOTH parties: the advance receipts / payments and refunds stay on the advance's ledger (one query).
  const bothIds = parties.filter((p) => p.type === "BOTH").map((p) => p.id);
  const advanceLinked = bothIds.length
    ? db.payment.findMany({
      where: {
        ...(small ? { partyId: { in: bothIds } } : { partyId: { not: null } }),
        OR: [{ partyAdvance: { isNot: null } }, { advanceRefund: { isNot: null } }],
      },
      select: {
        partyId: true, direction: true, amount: true,
        partyAdvance: { select: { direction: true } },
        advanceRefund: { select: { advance: { select: { direction: true } } } },
      },
    })
    : Promise.resolve([]);

  const [invoices, payments, salesReturns, notes, bills, purchaseReturns, overdueInv, openInv, openBills, linked] = await Promise.all([
    db.salesInvoice.groupBy({ by: ["partyId"], where: { ...partyFilter, status: { in: POSTED_INVOICE_STATUSES } }, _sum: { total: true } }),
    db.payment.groupBy({ by: ["partyId", "direction"], where: paymentWhere, _sum: { amount: true } }),
    db.salesReturn.groupBy({ by: ["partyId"], where: { ...partyFilter, status: "PROCESSED" }, _sum: { total: true } }),
    db.creditDebitNote.groupBy({
      by: ["partyId", "kind", "side", "refType"],
      where: { ...partyFilter, status: "POSTED", salesReturnId: null, purchaseReturnId: null },
      _sum: { amount: true },
    }),
    db.vendorBill.groupBy({ by: ["partyId"], where: { ...partyFilter, status: { in: POSTED_VENDOR_BILL_STATUSES } }, _sum: { total: true } }),
    db.purchaseReturn.groupBy({ by: ["partyId"], where: { ...partyFilter, status: "PROCESSED", vendorBillId: { not: null }, billedNet: false }, _sum: { total: true } }),
    db.salesInvoice.groupBy({
      by: ["partyId"], where: { ...partyFilter, status: { in: OPEN_INVOICE_STATUSES }, dueDate: { lt: today } },
      _sum: { total: true, amountPaid: true, amountReturned: true, amountCredited: true },
    }),
    db.salesInvoice.groupBy({ by: ["partyId"], where: { ...partyFilter, status: { in: OPEN_INVOICE_STATUSES } }, _count: { _all: true } }),
    db.vendorBill.groupBy({ by: ["partyId"], where: { ...partyFilter, status: { in: OPEN_VENDOR_BILL_STATUSES } }, _count: { _all: true } }),
    advanceLinked,
  ]);

  const acc = new Map<number, { cDr: number; cCr: number; sDr: number; sCr: number; overdue: number; openInvoices: number; openBills: number }>();
  const get = (id: number) => {
    let a = acc.get(id);
    if (!a) {
      a = { cDr: 0, cCr: 0, sDr: 0, sCr: 0, overdue: 0, openInvoices: 0, openBills: 0 };
      acc.set(id, a);
    }
    return a;
  };
  for (const p of parties) {
    const amt = money(p.openingBalance);
    if (amt <= 0) continue;
    const a = get(p.id);
    const dr = String(p.openingBalanceType ?? "DR").toUpperCase() !== "CR";
    if (openingLedgerSide(p.type, p.openingBalanceType) === "CUSTOMER") {
      if (dr) a.cDr += amt; else a.cCr += amt;
    } else if (dr) a.sDr += amt; else a.sCr += amt;
  }
  for (const r of invoices) if (byId.has(r.partyId)) get(r.partyId).cDr += money(r._sum.total);
  for (const r of salesReturns) if (byId.has(r.partyId)) get(r.partyId).cCr += money(r._sum.total);
  for (const r of bills) if (byId.has(r.partyId)) get(r.partyId).sCr += money(r._sum.total);
  for (const r of purchaseReturns) if (byId.has(r.partyId)) get(r.partyId).sDr += money(r._sum.total);
  // A receipt credits either ledger; a payment debits it (sign −1 takes a posting back).
  const postPayment = (a: ReturnType<typeof get>, side: LedgerSide, direction: string, amt: number) => {
    if (side === "CUSTOMER") {
      if (direction === "RECEIPT") a.cCr += amt; else a.cDr += amt;
    } else if (direction === "RECEIPT") a.sCr += amt;
    else a.sDr += amt;
  };
  for (const r of payments) {
    if (r.partyId == null) continue;
    const party = byId.get(r.partyId);
    if (!party) continue;
    postPayment(get(r.partyId), paymentLedgerSide(r.direction, party.type), r.direction, money(r._sum.amount));
  }
  // The grouped totals put a BOTH party's payments on the side of their direction: move the
  // advance-linked ones whose advance belongs to the other side (refunds) across.
  for (const p of linked) {
    if (p.partyId == null) continue;
    const party = byId.get(p.partyId);
    if (!party || party.type !== "BOTH") continue;
    const bySide = paymentLedgerSide(p.direction, party.type);
    const advanceSide = paymentLedgerSide(p.direction, party.type, paymentAdvanceDirection(p));
    if (bySide === advanceSide) continue;
    const a = get(p.partyId);
    const amt = money(p.amount);
    postPayment(a, bySide, p.direction, -amt);
    postPayment(a, advanceSide, p.direction, amt);
  }
  for (const r of notes) {
    const party = byId.get(r.partyId);
    if (!party) continue;
    const a = get(r.partyId);
    const amt = money(r._sum.amount);
    if (noteLedgerSide(r, party.type) === "CUSTOMER") {
      if (r.kind === "CREDIT") a.cCr += amt; else a.cDr += amt;
    } else if (r.kind === "CREDIT") a.sDr += amt;
    else a.sCr += amt;
  }
  for (const r of overdueInv) {
    if (!byId.has(r.partyId)) continue;
    get(r.partyId).overdue += Math.max(0, money(
      Number(r._sum.total ?? 0) - Number(r._sum.amountPaid ?? 0) - Number(r._sum.amountReturned ?? 0) - Number(r._sum.amountCredited ?? 0),
    ));
  }
  for (const r of openInv) if (byId.has(r.partyId)) get(r.partyId).openInvoices = r._count._all;
  for (const r of openBills) if (byId.has(r.partyId)) get(r.partyId).openBills = r._count._all;

  for (const p of parties) {
    const a = acc.get(p.id);
    if (!a) {
      out.set(p.id, { receivable: 0, payable: 0, net: 0, overdue: 0, openInvoices: 0, openBills: 0 });
      continue;
    }
    const receivable = money(a.cDr - a.cCr);
    const payable = money(a.sCr - a.sDr);
    out.set(p.id, { receivable, payable, net: money(receivable - payable), overdue: money(a.overdue), openInvoices: a.openInvoices, openBills: a.openBills });
  }
  return out;
}
