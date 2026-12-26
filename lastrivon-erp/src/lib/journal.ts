import type { AccountType } from "@prisma/client";
import { prisma, type DbClient } from "./db";
import { nextNumber } from "./numbering";
import { HttpError } from "./api";
import { assertBooksOpen } from "./controls";
import { ROLLUP_ITEM_TYPES, itemUnitValue } from "./valuation";

/**
 * Double-entry general ledger: every journal posts strictly balanced and
 * accepts an optional Prisma transaction client `db`.
 *
 * Books lock (round 3): postJournal refuses a journal dated (IST day) on or before
 * Company.booksLockedUntil with 409 "Books are locked up to DD-MM-YYYY"; a no-op
 * while the books are open. Reversals are dated on an open day (usually today).
 *
 * GRN vs Vendor Bill clearing:
 *   GRN accept:             Dr Stock (1300) / Cr GRN Clearing (2110)
 *   GRN-linked Vendor Bill: Dr GRN Clearing (2110) [+ variance to 5100]
 *                           Dr Input GST (1305) / Cr Creditors (2100)
 *   Direct Vendor Bill:     Dr Purchases (5100) + Dr Input GST (1305) / Cr Creditors (2100)
 *                           (its free-text lines never move stock, so they must not inflate 1300)
 *
 * Perpetual inventory (Stock 1300 always equals valued quantity on hand):
 *   Dispatch:               Dr COGS (5050) / Cr Stock (1300) at the valuation rate
 *   Dispatch cancel:        reverses the dispatch COGS at its stored unit cost
 *   Sales-return restock:   Dr Stock (1300) / Cr COGS (5050) at the dispatch unit cost
 *   Opening stock entry:    Dr Stock (1300) / Cr Opening Balance Equity (3200)
 *   Stock adjustment ±:     Stock (1300) against Inventory Adjustment (5060)
 *   Production consume/output, issue slips and other warehouse transfers move
 *   value between stock locations inside 1300 and post no journal.
 *   Production variance (only with Company.postProductionVariance, default off):
 *                           on completion, output value − consumed value at the valuation
 *                           rates: Dr Stock (1300) / Cr Production Variance (5150) when the
 *                           output is worth more, Dr 5150 / Cr 1300 when less; none below ₹0.01.
 */
export const ACC = {
  Cash: "1005",
  Debtors: "1100",
  SupplierAdvances: "1150",
  Bank: "1200",
  Stock: "1300",
  InputGST: "1305",
  TdsReceivable: "1310",
  Creditors: "2100",
  GrnClearing: "2110",
  CustomerAdvances: "2150",
  OutputCGST: "2210",
  OutputSGST: "2220",
  OutputIGST: "2230",
  TdsPayable: "2240",
  OpeningEquity: "3200",
  Sales: "4100",
  // Round 6: freight and packing charged on sales invoices (created on first use).
  FreightRecovered: "4150",
  Cogs: "5050",
  InventoryAdjustment: "5060",
  ProductionVariance: "5150",
  Purchases: "5100",
  JobworkCharges: "5110",
  // Round 6: bank charges on receipts / payments (created on first use, SYSTEM_ACCOUNTS)
  BankCharges: "5720",
  RoundOff: "5790",
  TdsInterest: "5910",
} as const;

export type JLine = { accountCode: string; debit?: number; credit?: number; notes?: string };

const r2 = (n: number) => Math.round(n * 100) / 100;

async function acc(code: string, db: DbClient) {
  const a = await db.account.findUnique({ where: { code } });
  if (!a) throw new HttpError(`Chart of accounts missing code ${code} (seed the COA)`, 500);
  if (a.isGroup || !a.isActive) {
    throw new HttpError(`Account ${code} is not an active postable account`, 422);
  }
  return a;
}

/**
 * Round 3 · B10: the books lock of postJournal. Every Prisma client and transaction client has the
 * Company model; a hand-made ledger stub without it (unit tests) has no books lock to check.
 */
async function assertJournalDayOpen(date: Date, db: DbClient): Promise<void> {
  if ((db as { company?: unknown }).company === undefined) return;
  await assertBooksOpen(date, db);
}

export async function postJournal(
  date: Date,
  narration: string,
  lines: JLine[],
  db: DbClient = prisma,
) {
  // Round 3 · B10: no journal may land on a day inside locked books (no-op while they are open).
  await assertJournalDayOpen(date, db);
  const prepared: { accountId: number; debit: number; credit: number; notes?: string }[] = [];
  for (const l of lines) {
    const debit = r2(Number(l.debit ?? 0));
    const credit = r2(Number(l.credit ?? 0));
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) {
      throw new HttpError("Journal debit/credit amounts must be finite non-negative numbers", 400);
    }
    if (debit === 0 && credit === 0) continue;
    if (debit > 0 && credit > 0) {
      throw new HttpError("A journal line cannot contain both debit and credit", 400);
    }
    const account = await acc(l.accountCode, db);
    prepared.push({ accountId: account.id, debit, credit, notes: l.notes });
  }
  if (prepared.length < 2) {
    throw new HttpError("Journal entry must have at least two non-zero lines", 400);
  }
  const totalDebit = r2(prepared.reduce((s, l) => s + l.debit, 0));
  const totalCredit = r2(prepared.reduce((s, l) => s + l.credit, 0));
  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    throw new HttpError(
      `Journal is not balanced: debits ${totalDebit.toFixed(2)} vs credits ${totalCredit.toFixed(2)}`,
      422,
    );
  }
  const number = await nextNumber("JE", db);
  return db.journalEntry.create({
    data: {
      number,
      date,
      narration,
      status: "POSTED",
      totalDebit,
      totalCredit,
      lines: { create: prepared },
    },
  });
}

export type InvoiceJournalInput = {
  number: string;
  date: Date;
  subtotal: number;
  discount?: number;
  /** Round 6: freight and packing charged on the invoice (taxable; output GST is in cgst / sgst / igst). */
  freight?: number;
  packing?: number;
  roundOff?: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
};

/**
 * The journal lines of an issued sales invoice: Dr Debtors (total), Cr Sales (subtotal − discount),
 * Cr Freight & Packing Recovered 4150 (freight + packing), Cr Output GST, ± Round Off. Swap debit and
 * credit for a reversal.
 */
export function invoiceJournalLines(inv: InvoiceJournalInput): JLine[] {
  const netSales = r2(inv.subtotal - (inv.discount ?? 0));
  const charges = r2(Math.max(0, inv.freight ?? 0) + Math.max(0, inv.packing ?? 0));
  const roundOff = r2(inv.roundOff ?? 0);
  const lines: JLine[] = [{ accountCode: ACC.Debtors, debit: r2(inv.total) }];
  if (netSales > 0) lines.push({ accountCode: ACC.Sales, credit: netSales });
  if (charges > 0) lines.push({ accountCode: ACC.FreightRecovered, credit: charges, notes: "Freight & packing" });
  if (inv.cgst > 0) lines.push({ accountCode: ACC.OutputCGST, credit: r2(inv.cgst) });
  if (inv.sgst > 0) lines.push({ accountCode: ACC.OutputSGST, credit: r2(inv.sgst) });
  if (inv.igst > 0) lines.push({ accountCode: ACC.OutputIGST, credit: r2(inv.igst) });
  if (roundOff > 0) lines.push({ accountCode: ACC.RoundOff, credit: roundOff });
  if (roundOff < 0) lines.push({ accountCode: ACC.RoundOff, debit: Math.abs(roundOff) });
  return lines;
}

/** Sales invoice issued: Dr Debtors (total), Cr Sales (subtotal - discount), Cr freight & packing, Cr Output GST, +/- Round Off. */
export async function autoJournalInvoice(inv: InvoiceJournalInput, db: DbClient = prisma) {
  const lines = invoiceJournalLines(inv);
  // Charts of accounts older than round 6 get the freight & packing income account on first use.
  if (lines.some((l) => l.accountCode === ACC.FreightRecovered)) await ensureAccount(ACC.FreightRecovered, db);
  return postJournal(inv.date, `Sales invoice ${inv.number} issued`, lines, db);
}

/**
 * Payment received: Dr Cash/Bank, Cr Debtors. Payment made: Dr Creditors, Cr Cash/Bank.
 *
 * Round 6: `accountCode` is the bank / cash ledger the money moved through (default: Cash 1005 for
 * CASH, else Bank 1200, the round-1 rule). `bankCharges` (non-cash modes) are booked to Bank Charges
 * 5720 (created on first use): a receipt credits Debtors with the gross amount and the ledger gets
 * amount − charges; a payment debits Creditors with the amount and the ledger pays amount + charges.
 */
export async function autoJournalPayment(
  p: {
    number: string;
    date: Date;
    direction: "RECEIPT" | "PAYMENT";
    amount: number;
    mode?: string;
    accountCode?: string | null;
    bankCharges?: number | null;
  },
  db: DbClient = prisma,
) {
  const liquidity = p.accountCode || (p.mode === "CASH" ? ACC.Cash : ACC.Bank);
  const amt = r2(p.amount);
  const charges = r2(Number(p.bankCharges ?? 0));
  if (!Number.isFinite(charges) || charges < 0) throw new HttpError("Bank charges must be zero or a positive amount", 422);
  if (charges > 0 && p.direction === "RECEIPT" && charges >= amt) {
    throw new HttpError("Bank charges must be less than the amount received", 422);
  }
  if (charges > 0) await ensureAccount(ACC.BankCharges, db);
  const lines: JLine[] =
    p.direction === "RECEIPT"
      ? [
        { accountCode: liquidity, debit: r2(amt - charges) },
        ...(charges > 0 ? [{ accountCode: ACC.BankCharges, debit: charges, notes: `Bank charges ${p.number}` }] : []),
        { accountCode: ACC.Debtors, credit: amt },
      ]
      : [
        { accountCode: ACC.Creditors, debit: amt },
        ...(charges > 0 ? [{ accountCode: ACC.BankCharges, debit: charges, notes: `Bank charges ${p.number}` }] : []),
        { accountCode: liquidity, credit: r2(amt + charges) },
      ];
  return postJournal(p.date, `Payment ${p.number} (${p.direction.toLowerCase()})`, lines, db);
}

/** GRN accepted: Dr Stock, Cr GRN Clearing (no double-count when vendor bill is posted). */
export async function autoJournalGrn(
  g: { number: string; date: Date; subtotal: number },
  db: DbClient = prisma,
) {
  const subtotal = r2(g.subtotal);
  if (subtotal <= 0) return null;
  return postJournal(
    g.date,
    `Goods receipt ${g.number} accepted`,
    [
      { accountCode: ACC.Stock, debit: subtotal },
      { accountCode: ACC.GrnClearing, credit: subtotal },
    ],
    db,
  );
}

function vendorBillLines(
  vb: { subtotal: number; gstTotal: number; total: number; grnSubtotal?: number | null },
  reverse: boolean,
): JLine[] {
  const subtotal = r2(vb.subtotal);
  const gstTotal = r2(vb.gstTotal);
  const total = r2(vb.total);
  const raw: JLine[] = [];

  if (vb.grnSubtotal != null && vb.grnSubtotal > 0) {
    const grnAmt = r2(vb.grnSubtotal);
    const variance = r2(subtotal - grnAmt);
    raw.push({ accountCode: ACC.GrnClearing, debit: grnAmt });
    if (variance > 0) raw.push({ accountCode: ACC.Purchases, debit: variance, notes: "GRN price variance" });
    if (variance < 0) raw.push({ accountCode: ACC.Purchases, credit: Math.abs(variance), notes: "GRN price variance" });
  } else if (subtotal > 0) {
    // Direct bills carry free-text lines without an item/warehouse: nothing enters
    // stock, so the cost is a purchase expense, not inventory.
    raw.push({ accountCode: ACC.Purchases, debit: subtotal });
  }
  if (gstTotal > 0) raw.push({ accountCode: ACC.InputGST, debit: gstTotal });
  if (total > 0) raw.push({ accountCode: ACC.Creditors, credit: total });

  if (!reverse) return raw;
  return raw.map((l) => ({
    accountCode: l.accountCode,
    debit: l.credit ?? 0,
    credit: l.debit ?? 0,
    notes: l.notes,
  }));
}

/** Vendor bill posted: clears GRN Clearing when linked to a GRN, otherwise debits Purchases. */
export async function autoJournalVendorBill(
  vb: { number: string; date: Date; subtotal: number; gstTotal: number; total: number; grnSubtotal?: number | null },
  db: DbClient = prisma,
) {
  return postJournal(vb.date, `Vendor bill ${vb.number} posted`, vendorBillLines(vb, false), db);
}

/** Vendor bill cancelled: reverses the original posted vendor bill journal. */
export async function autoJournalVendorBillCancel(
  vb: { number: string; date: Date; subtotal: number; gstTotal: number; total: number; grnSubtotal?: number | null },
  db: DbClient = prisma,
) {
  return postJournal(vb.date, `Vendor bill ${vb.number} cancelled (reversal)`, vendorBillLines(vb, true), db);
}

/** Sales return processed: exact reversal of net sales, output GST and round-off. */
export async function autoJournalSalesReturn(
  sr: { number: string; date: Date; subtotal: number; discount?: number; roundOff?: number; cgst: number; sgst: number; igst: number; total: number },
  db: DbClient = prisma,
) {
  if (r2(sr.total) <= 0) return null;
    const netSales = r2(sr.subtotal - (sr.discount ?? 0));
  const roundOff = r2(sr.roundOff ?? 0);
  const lines: JLine[] = [{ accountCode: ACC.Debtors, credit: r2(sr.total) }];
  if (netSales > 0) lines.push({ accountCode: ACC.Sales, debit: netSales });
  if (sr.cgst > 0) lines.push({ accountCode: ACC.OutputCGST, debit: r2(sr.cgst) });
  if (sr.sgst > 0) lines.push({ accountCode: ACC.OutputSGST, debit: r2(sr.sgst) });
  if (sr.igst > 0) lines.push({ accountCode: ACC.OutputIGST, debit: r2(sr.igst) });
  if (roundOff > 0) lines.push({ accountCode: ACC.RoundOff, debit: roundOff });
  if (roundOff < 0) lines.push({ accountCode: ACC.RoundOff, credit: Math.abs(roundOff) });
  return postJournal(sr.date, `Sales return ${sr.number} processed`, lines, db);
}

/** Purchase return processed: Dr Creditors, Cr Stock + Cr Input GST (or Dr GRN Clearing if unbilled). */
export async function autoJournalPurchaseReturn(
  pr: { number: string; date: Date; subtotal: number; cgst: number; sgst: number; igst: number; total: number; unbilledGrn?: boolean },
  db: DbClient = prisma,
) {
  const subtotal = r2(pr.subtotal);
  if (subtotal <= 0 && r2(pr.total) <= 0) return null;
  if (pr.unbilledGrn) {
    if (subtotal <= 0) return null;
    return postJournal(
      pr.date,
      `Purchase return ${pr.number} processed`,
      [
        { accountCode: ACC.GrnClearing, debit: subtotal },
        { accountCode: ACC.Stock, credit: subtotal },
      ],
      db,
    );
  }
  const tax = r2(pr.cgst + pr.sgst + pr.igst);
  const lines: JLine[] = [
    { accountCode: ACC.Creditors, debit: r2(pr.total) },
    { accountCode: ACC.Stock, credit: subtotal },
  ];
  if (tax > 0) lines.push({ accountCode: ACC.InputGST, credit: tax });
  return postJournal(pr.date, `Purchase return ${pr.number} processed`, lines, db);
}

/**
 * Valuation rate for perpetual-inventory postings (dispatch COGS, stock-entry decreases,
 * challan and scrap write-offs):
 *  1. weighted average of accepted GRN line rates for the item (ACCEPTED GRNs, 4 decimals);
 *  2. the item master purchase rate;
 *  3. round 3 · B10, FINISHED / SEMI_FINISHED items only (they are made, seldom bought): the item
 *     standard cost, then the cost of the item's approved STANDARD BOM (lib/valuation itemUnitValue:
 *     the cost frozen at approval, else the live roll-up);
 *  4. 0 when nothing is known (callers then skip the journal).
 * Steps 1-2 are unchanged, so an item that had a rate keeps it (the e2e FG keeps purchaseRate 1150);
 * raw materials, consumables and services keep the round-2 rule (GRN average, purchase rate, else 0).
 */
export async function itemValuationRate(itemId: number, db: DbClient = prisma): Promise<number> {
  const lines = await db.grnLine.findMany({
    where: { itemId, qtyAccepted: { gt: 0 }, rate: { gt: 0 }, grn: { status: "ACCEPTED" } },
    select: { qtyAccepted: true, rate: true },
  });
  let qty = 0;
  let value = 0;
  for (const line of lines) {
    qty += Number(line.qtyAccepted);
    value += Number(line.qtyAccepted) * Number(line.rate ?? 0);
  }
  if (qty > 0 && value > 0) return Math.round((value / qty) * 10000) / 10000;
  const item = await db.item.findUnique({ where: { id: itemId }, select: { purchaseRate: true, type: true, standardCost: true } });
  const fallback = Number(item?.purchaseRate ?? 0);
  if (Number.isFinite(fallback) && fallback > 0) return fallback;
  if (!item || !ROLLUP_ITEM_TYPES.includes(item.type)) return 0;
  const standard = Number(item.standardCost ?? 0);
  if (Number.isFinite(standard) && standard > 0) return standard;
  // GRN average, purchase rate and standard cost are all 0 here, so this is the BOM roll-up or 0.
  const unit = await itemUnitValue(itemId, db);
  return Number.isFinite(unit.rate) && unit.rate > 0 ? unit.rate : 0;
}

/** System accounts introduced with perpetual inventory: [name, type, parent group code]. */
const INVENTORY_SYSTEM_ACCOUNTS: Record<string, [string, "EQUITY" | "EXPENSE", string]> = {
  [ACC.OpeningEquity]: ["Opening Balance Equity", "EQUITY", "3000"],
  [ACC.Cogs]: ["Cost of Goods Sold", "EXPENSE", "5000"],
  [ACC.InventoryAdjustment]: ["Inventory Adjustment", "EXPENSE", "5000"],
};

/** Create a missing inventory system account (older charts of accounts predate them). */
async function ensureInventoryAccount(code: string, db: DbClient): Promise<void> {
  const spec = INVENTORY_SYSTEM_ACCOUNTS[code];
  if (!spec) return;
  if (await db.account.findUnique({ where: { code }, select: { id: true } })) return;
  const [name, type, parentCode] = spec;
  const parent = await db.account.findUnique({ where: { code: parentCode }, select: { id: true } });
  await db.account.create({ data: { code, name, type, parentId: parent?.id ?? null } });
}

/**
 * Value movement between Stock (1300) and a contra account. Positive `stockValue`
 * debits Stock, negative credits it; zero posts nothing.
 */
export async function autoJournalStockValue(
  date: Date,
  narration: string,
  stockValue: number,
  contraAccount: string,
  db: DbClient = prisma,
) {
  const value = r2(stockValue);
  if (Math.abs(value) < 0.01) return null;
  await ensureInventoryAccount(contraAccount, db);
  const lines: JLine[] = value > 0
    ? [{ accountCode: ACC.Stock, debit: value }, { accountCode: contraAccount, credit: value }]
    : [{ accountCode: contraAccount, debit: -value }, { accountCode: ACC.Stock, credit: -value }];
  return postJournal(date, narration, lines, db);
}

/**
 * System accounts the app may create on first use, for charts of accounts that predate them:
 * code -> name, type and parent group code. Covers the perpetual-inventory accounts above, Stock
 * 1300 and Production Variance 5150 (round 3), and the round-2 advance and TDS accounts.
 *
 * Advance and TDS postings (all through postJournal, after ensureAccounts). Each one also has a
 * Payment document (PartyAdvance.paymentId, AdvanceRefund.paymentId, TdsDeduction.paymentId,
 * TdsReceivable.paymentId) so document-based party balances stay right. Post these journals
 * for those documents, not autoJournalPayment (which always uses Debtors / Creditors):
 *   Customer advance received:   Dr Cash/Bank (net) + Dr TDS Receivable 1310 (TDS) / Cr Advances from Customers 2150
 *   Adjust against an invoice:   Dr 2150 / Cr Debtors 1100
 *   Refund to the customer:      Dr 2150 / Cr Cash/Bank
 *   Supplier advance paid:       Dr Advances to Suppliers 1150 / Cr Cash/Bank (net) + Cr TDS Payable 2240 (TDS)
 *   Adjust against a bill:       Dr Creditors 2100 / Cr 1150
 *   Refund from the supplier:    Dr Cash/Bank / Cr 1150
 *   TDS deducted on a bill:      Dr Creditors 2100 / Cr TDS Payable 2240
 *   TDS challan deposited:       Dr 2240 (tax) + Dr Interest & Late Fee on TDS 5910 / Cr Bank
 *   TDS deducted by a customer:  Dr TDS Receivable 1310 / Cr Debtors 1100
 */
export const SYSTEM_ACCOUNTS: Readonly<Record<string, { name: string; type: AccountType; parentCode: string }>> = {
  ...Object.fromEntries(
    Object.entries(INVENTORY_SYSTEM_ACCOUNTS).map(([code, [name, type, parentCode]]) => [code, { name, type, parentCode }]),
  ),
  // Round 3 · B10: Stock (the perpetual-inventory asset) and the optional production variance.
  [ACC.Stock]: { name: "Stock in Hand", type: "ASSET", parentCode: "1000" },
  [ACC.ProductionVariance]: { name: "Production Variance", type: "EXPENSE", parentCode: "5000" },
  [ACC.SupplierAdvances]: { name: "Advances to Suppliers", type: "ASSET", parentCode: "1000" },
  [ACC.TdsReceivable]: { name: "TDS Receivable", type: "ASSET", parentCode: "1000" },
  [ACC.CustomerAdvances]: { name: "Advances from Customers", type: "LIABILITY", parentCode: "2000" },
  [ACC.TdsPayable]: { name: "TDS Payable", type: "LIABILITY", parentCode: "2000" },
  [ACC.TdsInterest]: { name: "Interest & Late Fee on TDS", type: "EXPENSE", parentCode: "5000" },
  // Round 6: freight / packing charged to customers on sales invoices.
  [ACC.FreightRecovered]: { name: "Freight & Packing Recovered", type: "INCOME", parentCode: "4000" },
  // Round 6: bank charges kept by the bank on receipts / charged on payments (autoJournalPayment)
  [ACC.BankCharges]: { name: "Bank Charges", type: "EXPENSE", parentCode: "5000" },
};

/**
 * Return the account with `code`. When it is missing and is one of SYSTEM_ACCOUNTS, create it
 * under its parent group (no parent when the group is missing too). An existing account is
 * returned as it is: postJournal still rejects a group or inactive account. Any other missing
 * code is an error, as in postJournal.
 */
export async function ensureAccount(code: string, db: DbClient = prisma) {
  const existing = await db.account.findUnique({ where: { code } });
  if (existing) return existing;
  const spec = SYSTEM_ACCOUNTS[code];
  if (!spec) throw new HttpError(`Chart of accounts missing code ${code} (seed the COA)`, 500);
  const parent = await db.account.findUnique({ where: { code: spec.parentCode }, select: { id: true } });
  // upsert, so two requests creating the same account at once do not fail on the unique code
  return db.account.upsert({
    where: { code },
    update: {},
    create: { code, name: spec.name, type: spec.type, parentId: parent?.id ?? null },
  });
}

/** ensureAccount for several codes, one after another (safe inside a transaction). */
export async function ensureAccounts(codes: readonly string[], db: DbClient = prisma) {
  const accounts = [];
  for (const code of codes) accounts.push(await ensureAccount(code, db));
  return accounts;
}

/**
 * Production variance journal (round 3 · B10). completeProductionBatch posts it only while
 * Company.postProductionVariance is on (default off: production is value-neutral inside 1300).
 * `variance` = output value − consumed value, both at itemValuationRate:
 *   > 0: Dr Stock (1300) / Cr Production Variance (5150) — the output is worth more than its inputs;
 *   < 0: Dr Production Variance (5150) / Cr Stock (1300) — the inputs cost more than the output is worth.
 * GL 1300 then follows the valued quantity on hand. Nothing is posted (null) below ₹0.01. Missing
 * 1300 / 5150 accounts are created on first use (SYSTEM_ACCOUNTS); the books lock applies (postJournal).
 */
export async function autoJournalProductionVariance(
  date: Date,
  narration: string,
  variance: number,
  db: DbClient = prisma,
) {
  const value = r2(Number(variance));
  if (!Number.isFinite(value) || Math.abs(value) < 0.01) return null;
  await ensureAccounts([ACC.Stock, ACC.ProductionVariance], db);
  const lines: JLine[] = value > 0
    ? [{ accountCode: ACC.Stock, debit: value }, { accountCode: ACC.ProductionVariance, credit: value }]
    : [{ accountCode: ACC.ProductionVariance, debit: -value }, { accountCode: ACC.Stock, credit: -value }];
  return postJournal(date, narration, lines, db);
}
