/**
 * Aging of receivables and payables: one definition for both sides (round 3 · A8 financeReports).
 *
 * - AGING_BUCKETS / bucketOf / agingOf: the shared bucket rule. The age is counted in IST calendar
 *   days from the due date (or the document date when there is none) to the as-of day. A document due
 *   today has age 0 and is not overdue; one due later has a negative age and is flagged `notDue`.
 *   A not-yet-due amount stays in the "0-30" bucket (receivables-aging.test.ts pins that), and the
 *   totals carry it again as `notDue` so screens can show "Not yet due" on its own.
 * - buildAging: by-party and bucket totals of aged rows (used by both sides and the pure
 *   buildReceivablesAging in ./receivablesAging).
 * - loadLedgerAging(db, side, asOf): the open items of one ledger side, built so that the totals agree
 *   with the party ledger (computePartyBalances, lib/partyLedger.ts):
 *     customer side: open invoices, invoice credit balances, party opening balances, open customer
 *       advances (negative), receipts on account (negative), refunds paid, notes not tied to an invoice;
 *     supplier side: open vendor bills net of the supplier notes raised on them, bill debit balances,
 *       openings, open supplier advances (negative), payments on account (negative), refunds received,
 *       notes not tied to a bill.
 *   Money received / paid on account settles the opening balance first (it cannot be allocated to it),
 *   and plain refunds first use up the credits they refund, so a settled opening balance does not
 *   linger as "+X in 90+, −X in 0-30".
 *   With `reconcile` (the default) the result also carries the ledger figure per party and a warning
 *   for any party whose ledger balance and open items disagree (legacy data edited outside the flows).
 *
 * Balances are the current ones (as recorded today); `asOf` sets the day the ages are measured on.
 * The module takes the database client as an argument and has no runtime Prisma import.
 */
import type { DbClient } from "./db";
import { todayISO } from "./format";
import { advanceBalance } from "./advances";
import { POSTED_INVOICE_STATUSES } from "./invoice";
import { POSTED_VENDOR_BILL_STATUSES } from "./vendorBill";
import {
  computePartyBalances, noteLedgerSide, openingLedgerSide, paymentAdvanceDirection, paymentLedgerSide, type LedgerSide,
} from "./partyLedger";

export const AGING_BUCKETS = ["0-30", "31-60", "61-90", "90+"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];
export const NOT_DUE_LABEL = "Not yet due";

/** Bucket totals plus the not-yet-due part (already inside "0-30"). */
export type AgingTotals = Record<AgingBucket, number> & { notDue: number };

const DAY = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const EPS = 0.005;
const r2 = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** IST calendar day of a date (or a YYYY-MM-DD string) as YYYY-MM-DD; null when unreadable. */
export function istDay(d: Date | string): string | null {
  if (typeof d === "string" && ISO_DAY.test(d.trim())) return d.trim();
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return null;
  return todayISO(dt);
}

function dayNumber(d: Date | string): number | null {
  const day = istDay(d);
  if (!day) return null;
  const [y, m, dd] = day.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, dd) / DAY);
}

/** Whole IST days from `basis` to `asOf` (negative when `basis` is later). 0 when either is unreadable. */
export function ageDays(basis: Date | string, asOf: Date | string = new Date()): number {
  const a = dayNumber(asOf);
  const b = dayNumber(basis);
  return a === null || b === null ? 0 : a - b;
}

export function bucketOf(age: number): AgingBucket {
  return age <= 30 ? "0-30" : age <= 60 ? "31-60" : age <= 90 ? "61-90" : "90+";
}

/** Age, bucket and the not-yet-due flag of a document due on `basis` (due date, else document date). */
export function agingOf(basis: Date | string, asOf: Date | string = new Date()): { age: number; bucket: AgingBucket; notDue: boolean } {
  const age = ageDays(basis, asOf);
  return { age, bucket: bucketOf(age), notDue: age < 0 };
}

export function emptyAgingTotals(): AgingTotals {
  return { "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0, notDue: 0 };
}

/** UTC midnight of the IST day of `d` (how date-only documents are stored). */
export function dayStart(d: Date | string): Date {
  return new Date(`${istDay(d) ?? todayISO()}T00:00:00.000Z`);
}

export type AgedRow = { party: string; partyId?: number | null; outstanding: number; bucket: AgingBucket; notDue: boolean };
export type AgingPartyRow = { partyId: number | null; party: string; total: number; notDue: number } & Record<AgingBucket, number>;

/** By-party and bucket totals of aged rows (signed outstanding; credits reduce their bucket). */
export function buildAging(rows: AgedRow[]): { byParty: AgingPartyRow[]; totals: AgingTotals; grand: number } {
  const parties = new Map<string, AgingPartyRow>();
  const totals = emptyAgingTotals();
  for (const row of rows) {
    const key = row.partyId != null ? `id:${row.partyId}` : `name:${row.party}`;
    const p = parties.get(key) ?? { partyId: row.partyId ?? null, party: row.party, total: 0, notDue: 0, "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
    p[row.bucket] = r2(p[row.bucket] + row.outstanding);
    totals[row.bucket] = r2(totals[row.bucket] + row.outstanding);
    if (row.notDue) {
      p.notDue = r2(p.notDue + row.outstanding);
      totals.notDue = r2(totals.notDue + row.outstanding);
    }
    parties.set(key, p);
  }
  const byParty = [...parties.values()]
    .map((p) => ({ ...p, total: r2(AGING_BUCKETS.reduce((s, b) => s + p[b], 0)) }))
    .sort((a, b) => b.total - a.total || a.party.localeCompare(b.party));
  return { byParty, totals, grand: r2(AGING_BUCKETS.reduce((s, b) => s + totals[b], 0)) };
}

/* ───────────────────────── ledger-reconciled open items ───────────────────────── */

export type AgingRowKind =
  | "INVOICE" | "BILL" | "OPENING" | "ADVANCE" | "ON_ACCOUNT" | "REFUND" | "CREDIT_NOTE" | "DEBIT_NOTE" | "CREDIT_BALANCE";

export const AGING_KIND_LABELS: Record<AgingRowKind, string> = {
  INVOICE: "Invoice",
  BILL: "Vendor bill",
  OPENING: "Opening balance",
  ADVANCE: "Advance (unadjusted)",
  ON_ACCOUNT: "On account",
  REFUND: "Refund",
  CREDIT_NOTE: "Credit note",
  DEBIT_NOTE: "Debit note",
  CREDIT_BALANCE: "Credit balance",
};

export type LedgerAgingRow = {
  /** Unique within the result, e.g. "INV:12", "OPEN:5", "ADV:3", "PAY:7", "NOTE:9", "BILL:4". */
  key: string;
  kind: AgingRowKind;
  /** Source document id (invoice / bill / advance / payment / note); null for an opening balance. */
  id: number | null;
  /** Document number, or "Opening balance". */
  number: string;
  partyId: number;
  party: string;
  partyCode: string;
  /** Document date (an opening balance: the day the party was created). */
  date: Date;
  /** Due date the age is counted from (bills: due date, else date + the supplier's credit days). */
  dueDate: Date | null;
  total: number;
  paid: number;
  returned: number;
  /** Notes netted into the document: invoice credit (− debit) notes, or bill debit − credit notes (sign as it changes the balance). */
  noted: number;
  /** Signed: + = they owe us (customer side) / we owe them (supplier side); − = a credit. */
  outstanding: number;
  age: number;
  bucket: AgingBucket;
  notDue: boolean;
  /** Positive balance past its due date (due today is not overdue). */
  overdue: boolean;
  /** Document status, OVERDUE when overdue (derived), else the row kind. */
  status: string;
  /** Supplier invoice number (bills) or the note's reference. */
  ref: string | null;
  href: string | null;
};

export type AgingPartyDifference = { partyId: number; party: string; ledger: number; aging: number; difference: number };

export type LedgerAging = {
  side: LedgerSide;
  /** YYYY-MM-DD, the IST day the ages are measured on. */
  asOf: string;
  rows: LedgerAgingRow[];
  byParty: AgingPartyRow[];
  totals: AgingTotals;
  grand: number;
  /** Σ of the overdue positive rows. */
  overdue: number;
  /** Ledger cross-check (null with reconcile: false). */
  ledger: { total: number; difference: number; parties: AgingPartyDifference[] } | null;
  warnings: string[];
};

type AgingParty = {
  id: number; code: string; name: string; type: string; openingBalance: unknown; openingBalanceType: string | null;
  creditDays: number | null; createdAt: Date;
};

type AgingPayment = {
  id: number; number: string; date: Date; direction: string; amount: unknown; mode: string; reference: string | null;
  partyId: number | null; invoiceId: number | null; vendorBillId: number | null;
  allocations: { amount: unknown }[];
  partyAdvance: { id: number; number: string; date: Date; direction: string; status: string; amount: unknown; adjustedAmount: unknown; refundedAmount: unknown } | null;
  advanceRefund: { advance: { direction: string } } | null;
  tdsDeduction: { refType: string } | null;
};

/**
 * How a payment shows among the open items of its ledger side:
 *  - APPLIED: on an invoice / bill already (its amount is inside amountPaid);
 *  - ADVANCE: the receipt / payment document of a party advance (the advance's unadjusted balance shows);
 *  - ON_ACCOUNT: money received / paid with nothing to apply it to (the unallocated part);
 *  - REFUND: money going back the other way that is not an advance refund;
 *  - NONE: inside another item (an advance refund, the TDS settlement of an advance).
 */
export function classifyPayment(p: AgingPayment, side: LedgerSide): { kind: "APPLIED" | "ADVANCE" | "ON_ACCOUNT" | "REFUND" | "NONE"; amount: number } {
  const amount = r2(num(p.amount));
  const inbound = side === "CUSTOMER" ? "RECEIPT" : "PAYMENT";
  if (p.direction !== inbound) {
    if (p.advanceRefund) return { kind: "NONE", amount: 0 };
    return { kind: "REFUND", amount };
  }
  if (p.partyAdvance) {
    if (p.partyAdvance.status === "CANCELLED") return { kind: "NONE", amount: 0 };
    return { kind: "ADVANCE", amount: advanceBalance({ amount: num(p.partyAdvance.amount), adjustedAmount: num(p.partyAdvance.adjustedAmount), refundedAmount: num(p.partyAdvance.refundedAmount) }) };
  }
  if (p.mode === "TDS" && p.tdsDeduction?.refType === "ADVANCE") return { kind: "NONE", amount: 0 };
  if (side === "CUSTOMER") {
    if (p.allocations.length) {
      const rest = r2(amount - p.allocations.reduce((s, a) => s + r2(num(a.amount)), 0));
      return rest > EPS ? { kind: "ON_ACCOUNT", amount: rest } : { kind: "APPLIED", amount: 0 };
    }
    if (p.invoiceId) return { kind: "APPLIED", amount: 0 };
    return { kind: "ON_ACCOUNT", amount };
  }
  if (p.vendorBillId) return { kind: "APPLIED", amount: 0 };
  // Round 6: a supplier payment settling several bills carries vendor-bill allocations.
  if (p.allocations.length) {
    const rest = r2(amount - p.allocations.reduce((s, a) => s + r2(num(a.amount)), 0));
    return rest > EPS ? { kind: "ON_ACCOUNT", amount: rest } : { kind: "APPLIED", amount: 0 };
  }
  return { kind: "ON_ACCOUNT", amount };
}

/** Use `credits` (negative rows) to offset `debit` (a positive amount), oldest first; returns what was used. */
function offsetFifo(credits: LedgerAgingRow[], debit: number): number {
  let left = r2(debit);
  for (const c of credits) {
    if (left <= EPS) break;
    if (c.outstanding >= -EPS) continue;
    const use = Math.min(left, -c.outstanding);
    c.outstanding = r2(c.outstanding + use);
    left = r2(left - use);
  }
  return r2(debit - left);
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * DAY);
}

/**
 * Open items of one ledger side (CUSTOMER = receivables, SUPPLIER = payables) that add up to the party
 * ledger (computePartyBalances). See the module comment for the rules.
 */
export async function loadLedgerAging(
  db: DbClient,
  side: LedgerSide,
  asOf: Date | string = new Date(),
  opts: { reconcile?: boolean; partyIds?: number[] } = {},
): Promise<LedgerAging> {
  const reconcile = opts.reconcile !== false;
  const asOfDay = istDay(asOf) ?? todayISO();
  const partyFilter = opts.partyIds?.length ? { partyId: { in: opts.partyIds } } : {};
  // Sequential on purpose: the client may be an interactive transaction.
  const parties: AgingParty[] = await db.party.findMany({
    where: opts.partyIds?.length ? { id: { in: opts.partyIds } } : undefined,
    select: { id: true, code: true, name: true, type: true, openingBalance: true, openingBalanceType: true, creditDays: true, createdAt: true },
  });
  const byId = new Map(parties.map((p) => [p.id, p]));
  const payments: AgingPayment[] = await db.payment.findMany({
    where: opts.partyIds?.length ? { partyId: { in: opts.partyIds } } : { partyId: { not: null } },
    select: {
      id: true, number: true, date: true, direction: true, amount: true, mode: true, reference: true,
      partyId: true, invoiceId: true, vendorBillId: true,
      allocations: { select: { amount: true } },
      partyAdvance: { select: { id: true, number: true, date: true, direction: true, status: true, amount: true, adjustedAmount: true, refundedAmount: true } },
      advanceRefund: { select: { advance: { select: { direction: true } } } },
      tdsDeduction: { select: { refType: true } },
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  const notes = await db.creditDebitNote.findMany({
    where: { ...partyFilter, status: "POSTED", salesReturnId: null, purchaseReturnId: null },
    select: { id: true, number: true, kind: true, date: true, partyId: true, refType: true, refId: true, refNo: true, amount: true, side: true },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });

  const rows: LedgerAgingRow[] = [];
  const postedBillIds = new Set<number>();
  const base = (p: AgingParty) => ({ partyId: p.id, party: p.name, partyCode: p.code });
  const push = (r: Omit<LedgerAgingRow, "age" | "bucket" | "notDue" | "overdue" | "status"> & { status?: string }) => {
    const basis = r.dueDate ?? r.date;
    const a = agingOf(basis, asOfDay);
    const overdue = r.outstanding > EPS && a.age > 0;
    rows.push({ ...r, ...a, overdue, status: overdue && (r.kind === "INVOICE" || r.kind === "BILL") ? "OVERDUE" : r.status ?? r.kind });
  };

  if (side === "CUSTOMER") {
    const invoices = await db.salesInvoice.findMany({
      where: { ...partyFilter, status: { in: POSTED_INVOICE_STATUSES } },
      select: {
        id: true, number: true, date: true, dueDate: true, status: true, partyId: true, total: true, amountPaid: true, amountReturned: true, amountCredited: true,
        salesReturns: { where: { status: "PROCESSED" }, select: { total: true } },
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    });
    for (const inv of invoices) {
      const p = byId.get(inv.partyId);
      if (!p) continue;
      const total = r2(num(inv.total));
      const paid = r2(num(inv.amountPaid));
      // The ledger counts every processed return; a stored amountReturned that lags behind them must not hide the credit.
      const returned = r2(Math.max(num(inv.amountReturned), inv.salesReturns.reduce((s, r) => s + num(r.total), 0)));
      const credited = r2(num(inv.amountCredited));
      const net = r2(total - paid - returned - credited);
      if (Math.abs(net) <= EPS) continue;
      push({
        key: `INV:${inv.id}`, kind: net > 0 ? "INVOICE" : "CREDIT_BALANCE", id: inv.id, number: inv.number, ...base(p),
        date: inv.date, dueDate: inv.dueDate, total, paid, returned, noted: r2(-credited), outstanding: net,
        status: net > 0 ? inv.status : "CREDIT_BALANCE", ref: null, href: `/invoices/${inv.id}`,
      });
    }
  } else {
    const bills = await db.vendorBill.findMany({
      where: { ...partyFilter, status: { in: POSTED_VENDOR_BILL_STATUSES } },
      select: {
        id: true, number: true, date: true, dueDate: true, status: true, partyId: true, total: true, amountPaid: true, amountReturned: true, supplierInvoiceNo: true,
        purchaseReturns: { where: { status: "PROCESSED", billedNet: false }, select: { total: true } },
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    });
    // Supplier notes raised on a posted bill change what is left to pay on it (VendorBill has no amountCredited).
    for (const b of bills) postedBillIds.add(b.id);
    const billIds = postedBillIds;
    const billNotes = new Map<number, number>();
    for (const n of notes) {
      const p = byId.get(n.partyId);
      if (!p || n.refType !== "VENDOR_BILL" || !n.refId || !billIds.has(n.refId)) continue;
      if (noteLedgerSide(n, p.type) !== "SUPPLIER") continue;
      const signed = n.kind === "DEBIT" ? num(n.amount) : -num(n.amount);
      billNotes.set(n.refId, r2((billNotes.get(n.refId) ?? 0) + signed));
    }
    for (const b of bills) {
      const p = byId.get(b.partyId);
      if (!p) continue;
      const total = r2(num(b.total));
      const paid = r2(num(b.amountPaid));
      const returned = r2(Math.max(num(b.amountReturned), b.purchaseReturns.reduce((s, r) => s + num(r.total), 0)));
      const noted = billNotes.get(b.id) ?? 0;
      const net = r2(total - paid - returned + noted);
      if (Math.abs(net) <= EPS) continue;
      const dueDate = b.dueDate ?? (p.creditDays && p.creditDays > 0 ? addDays(dayStart(b.date), p.creditDays) : null);
      push({
        key: `BILL:${b.id}`, kind: net > 0 ? "BILL" : "CREDIT_BALANCE", id: b.id, number: b.number, ...base(p),
        date: b.date, dueDate, total, paid, returned, noted, outstanding: net,
        status: net > 0 ? b.status : "CREDIT_BALANCE", ref: b.supplierInvoiceNo ?? null, href: `/vendor-bills/${b.id}`,
      });
    }
  }

  // Party opening balances on this side (DR is a receivable, CR a payable).
  for (const p of parties) {
    const amt = r2(num(p.openingBalance));
    if (amt <= EPS || openingLedgerSide(p.type, p.openingBalanceType) !== side) continue;
    const dr = String(p.openingBalanceType ?? "DR").toUpperCase() !== "CR";
    const signed = side === "CUSTOMER" ? (dr ? amt : -amt) : (dr ? -amt : amt);
    push({
      key: `OPEN:${p.id}`, kind: "OPENING", id: null, number: AGING_KIND_LABELS.OPENING, ...base(p),
      date: dayStart(p.createdAt), dueDate: null, total: signed, paid: 0, returned: 0, noted: 0, outstanding: signed,
      ref: dr ? "Dr" : "Cr", href: `/parties/${p.id}?tab=ledger`,
    });
  }

  // Notes not tied to an open document of this side.
  for (const n of notes) {
    const p = byId.get(n.partyId);
    if (!p || noteLedgerSide(n, p.type) !== side) continue;
    if (side === "CUSTOMER" && n.refType === "INVOICE") continue; // inside the invoice's amountCredited
    // Netted into its posted bill above (whether or not the bill still has a balance).
    if (side === "SUPPLIER" && n.refType === "VENDOR_BILL" && n.refId && postedBillIds.has(n.refId)) continue;
    const amount = r2(num(n.amount));
    // Customer side: a credit note lowers the receivable. Supplier side: a credit note lowers the payable.
    const signed = n.kind === "CREDIT" ? -amount : amount;
    push({
      key: `NOTE:${n.id}`, kind: n.kind === "CREDIT" ? "CREDIT_NOTE" : "DEBIT_NOTE", id: n.id, number: n.number, ...base(p),
      date: n.date, dueDate: null, total: signed, paid: 0, returned: 0, noted: 0, outstanding: signed,
      ref: n.refNo ?? null, href: "/credit-notes",
    });
  }

  // Payments: advances, money on account and refunds (applied payments are inside the documents).
  for (const pay of payments) {
    if (pay.partyId == null) continue;
    const p = byId.get(pay.partyId);
    if (!p) continue;
    if (paymentLedgerSide(pay.direction, p.type, paymentAdvanceDirection(pay)) !== side) continue;
    const c = classifyPayment(pay, side);
    if (c.amount <= EPS || c.kind === "APPLIED" || c.kind === "NONE") continue;
    if (c.kind === "ADVANCE" && pay.partyAdvance) {
      const adv = pay.partyAdvance;
      push({
        key: `ADV:${adv.id}`, kind: "ADVANCE", id: adv.id, number: adv.number, ...base(p),
        date: adv.date, dueDate: null, total: r2(-num(adv.amount)), paid: 0, returned: 0, noted: 0, outstanding: r2(-c.amount),
        ref: pay.number, href: `/advances/${adv.id}`,
      });
    } else if (c.kind === "ON_ACCOUNT") {
      push({
        key: `PAY:${pay.id}`, kind: "ON_ACCOUNT", id: pay.id, number: pay.number, ...base(p),
        date: pay.date, dueDate: null, total: r2(-num(pay.amount)), paid: 0, returned: 0, noted: 0, outstanding: r2(-c.amount),
        ref: pay.reference ?? pay.mode, href: null,
      });
    } else if (c.kind === "REFUND") {
      push({
        key: `PAY:${pay.id}`, kind: "REFUND", id: pay.id, number: pay.number, ...base(p),
        date: pay.date, dueDate: null, total: c.amount, paid: 0, returned: 0, noted: 0, outstanding: c.amount,
        ref: pay.reference ?? pay.mode, href: null,
      });
    }
  }

  // Settle per party: plain refunds use up the credits they pay back, then money on account settles
  // the opening balance. Only sums inside one party move, so the party total does not change.
  const byParty = new Map<number, LedgerAgingRow[]>();
  for (const r of rows) {
    const list = byParty.get(r.partyId) ?? [];
    list.push(r);
    byParty.set(r.partyId, list);
  }
  for (const list of byParty.values()) {
    const oldest = (a: LedgerAgingRow, b: LedgerAgingRow) => a.date.getTime() - b.date.getTime() || a.key.localeCompare(b.key);
    const plainCredits = list.filter((r) => (r.kind === "ON_ACCOUNT" || r.kind === "CREDIT_BALANCE" || r.kind === "CREDIT_NOTE") && r.outstanding < -EPS).sort(oldest);
    for (const refund of list.filter((r) => r.kind === "REFUND").sort(oldest)) {
      refund.outstanding = r2(refund.outstanding - offsetFifo(plainCredits, refund.outstanding));
    }
    const opening = list.find((r) => r.kind === "OPENING" && r.outstanding > EPS);
    if (opening) {
      const onAccount = list.filter((r) => r.kind === "ON_ACCOUNT" && r.outstanding < -EPS).sort(oldest);
      opening.outstanding = r2(opening.outstanding - offsetFifo(onAccount, opening.outstanding));
    }
  }
  const kept = rows
    .filter((r) => Math.abs(r.outstanding) > EPS)
    .map((r) => ({ ...r, overdue: r.outstanding > EPS && r.age > 0 }))
    .sort((a, b) => b.age - a.age || a.party.localeCompare(b.party) || a.key.localeCompare(b.key));

  const agg = buildAging(kept);
  const result: LedgerAging = {
    side,
    asOf: asOfDay,
    rows: kept,
    byParty: agg.byParty,
    totals: agg.totals,
    grand: agg.grand,
    overdue: r2(kept.filter((r) => r.overdue).reduce((s, r) => s + r.outstanding, 0)),
    ledger: null,
    warnings: [],
  };
  if (!reconcile) return result;

  const balances = await computePartyBalances(db, parties, new Date(`${asOfDay}T00:00:00.000Z`));
  const agingByParty = new Map<number, number>();
  for (const r of kept) agingByParty.set(r.partyId, r2((agingByParty.get(r.partyId) ?? 0) + r.outstanding));
  let ledgerTotal = 0;
  const diffs: AgingPartyDifference[] = [];
  for (const p of parties) {
    const bal = balances.get(p.id);
    const ledger = r2(side === "CUSTOMER" ? bal?.receivable ?? 0 : bal?.payable ?? 0);
    ledgerTotal = r2(ledgerTotal + ledger);
    const aging = agingByParty.get(p.id) ?? 0;
    const difference = r2(ledger - aging);
    if (Math.abs(difference) >= 0.01) diffs.push({ partyId: p.id, party: p.name, ledger, aging, difference });
  }
  const difference = r2(ledgerTotal - result.grand);
  result.ledger = { total: ledgerTotal, difference, parties: diffs.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)) };
  if (diffs.length) {
    const sample = diffs.slice(0, 3).map((d) => `${d.party} (ledger ${d.ledger.toFixed(2)}, open items ${d.aging.toFixed(2)})`).join("; ");
    result.warnings.push(
      `${diffs.length} part${diffs.length === 1 ? "y's" : "ies'"} ledger balance differs from the open items by ${difference.toFixed(2)} in total: ${sample}${diffs.length > 3 ? "; …" : ""}. ` +
        "Usually a document edited outside its flow (an amount paid / returned not backed by a payment or return); review the party ledger.",
    );
  }
  return result;
}
