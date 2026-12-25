import { prisma } from "@/lib/db";
import { ACC } from "@/lib/journal";
import { invoiceAgeDays } from "@/lib/invoice";
import { ACTIONABLE_ADVANCE_STATUSES, advanceBalance } from "@/lib/advances";
import { buildReceivablesAging, RECEIVABLES_AGING_BUCKETS, type ReceivablesAgingBucket } from "@/lib/receivablesAging";
import { pendingDeposits } from "@/server/api/tds";
import {
  cashAndBank, ledgerBalances, num, openInvoices, openVendorBills, r2, sumBalances, topBy, type LedgerAccount,
} from "./common";
import { lastMonths, previousMonthBounds, monthBounds, sumByMonth } from "./period";
import { AGING_COLORS } from "./sales";

const OUTPUT_GST = [ACC.OutputCGST, ACC.OutputSGST, ACC.OutputIGST] as const;
const GST_LABEL: Record<string, string> = { [ACC.OutputCGST]: "Output CGST", [ACC.OutputSGST]: "Output SGST", [ACC.OutputIGST]: "Output IGST" };

/** Income, expense and net profit of one ledger map (journal sign convention: debit − credit). */
function pnl(ledger: Map<string, LedgerAccount>) {
  let income = 0;
  let expense = 0;
  for (const a of ledger.values()) {
    if (a.type === "INCOME") income -= a.balance;
    else if (a.type === "EXPENSE") expense += a.balance;
  }
  return { income: r2(income), expense: r2(expense), net: r2(income - expense) };
}

/** Output GST (credit-heavy liability) minus input GST credit (debit-heavy asset) for one ledger map. */
function gst(ledger: Map<string, LedgerAccount>) {
  const output = OUTPUT_GST.map((code) => ({ code, label: GST_LABEL[code], value: r2(-(ledger.get(code)?.balance ?? 0)) }));
  const outputTotal = r2(output.reduce((s, o) => s + o.value, 0));
  const input = r2(ledger.get(ACC.InputGST)?.balance ?? 0);
  return { output, outputTotal, input, net: r2(outputTotal - input) };
}

const ageBucket = (age: number): ReceivablesAgingBucket => (age <= 30 ? "0-30" : age <= 60 ? "31-60" : age <= 90 ? "61-90" : "90+");

/** Optional round-2 tiles, loaded only for users who can read the module. */
export type AccountingDashboardOptions = { tds?: boolean; advances?: boolean };

/** TDS deducted and waiting for a challan (the TDS module's pendingDeposits()), with the overdue part. */
export type TdsPendingTile = { count: number; amount: number; overdueCount: number; overdue: number; interest: number; nextDue: string | null };

/** Unadjusted balances of open party advances by direction (amount − adjusted − refunded). */
export type OpenAdvancesTile = { customer: number; customerCount: number; supplier: number; supplierCount: number };

async function tdsPendingTile(now: Date): Promise<TdsPendingTile> {
  const rows = await pendingDeposits(now);
  const overdue = rows.filter((r) => r.overdue);
  const upcoming = rows.filter((r) => !r.overdue).map((r) => r.dueDate).sort();
  return {
    count: rows.length,
    amount: r2(rows.reduce((s, r) => s + r.amount, 0)),
    overdueCount: overdue.length,
    overdue: r2(overdue.reduce((s, r) => s + r.amount, 0)),
    interest: r2(overdue.reduce((s, r) => s + r.interest, 0)),
    nextDue: upcoming[0] ?? null,
  };
}

async function openAdvancesTile(): Promise<OpenAdvancesTile> {
  const rows = await prisma.partyAdvance.findMany({
    where: { status: { in: [...ACTIONABLE_ADVANCE_STATUSES] } },
    select: { direction: true, amount: true, adjustedAmount: true, refundedAmount: true },
  });
  const tile: OpenAdvancesTile = { customer: 0, customerCount: 0, supplier: 0, supplierCount: 0 };
  for (const a of rows) {
    const open = advanceBalance(a);
    if (open <= 0.005) continue;
    if (a.direction === "RECEIVED") { tile.customer = r2(tile.customer + open); tile.customerCount += 1; }
    else { tile.supplier = r2(tile.supplier + open); tile.supplierCount += 1; }
  }
  return tile;
}

/**
 * Accounts dashboard. Balances come from POSTED journals (the same source as the trial
 * balance, P&L and general ledger); receivables / payables come from open documents, like
 * the receivables-aging report, because party opening balances are not journalised.
 * The receipts / payments-out totals are cash and bank movements: the "TDS" settlement documents
 * (tax withheld, no money moved) are left out; advances and their refunds are real money and count.
 */
export async function loadAccountingDashboard(now: Date = new Date(), opts: AccountingDashboardOptions = {}) {
  const months = lastMonths(12, now);
  const cur = monthBounds(now);
  const prev = previousMonthBounds(now);
  const quarterStart = months[months.length - 3].start;

  const [
    ledger, ledgerCur, ledgerPrev, invoices, bills, expCur, expQuarter, plLines, journals, payments, payMonth, draftJournals,
    tdsPending, openAdvances,
  ] = await Promise.all([
    ledgerBalances(),
    ledgerBalances({ from: cur.start, to: cur.end }),
    ledgerBalances({ from: prev.start, to: prev.end }),
    openInvoices(prisma, now),
    openVendorBills(prisma, now),
    prisma.expense.findMany({ where: { date: { gte: cur.start, lt: cur.end } }, select: { category: true, amount: true, taxAmount: true } }),
    prisma.expense.findMany({ where: { date: { gte: quarterStart, lt: cur.end } }, select: { category: true, amount: true, taxAmount: true } }),
    prisma.journalLine.findMany({
      where: { journalEntry: { status: "POSTED", date: { gte: months[0].start, lt: cur.end } }, account: { type: { in: ["INCOME", "EXPENSE"] } } },
      select: { debit: true, credit: true, account: { select: { type: true } }, journalEntry: { select: { date: true } } },
    }),
    prisma.journalEntry.findMany({
      orderBy: [{ date: "desc" }, { id: "desc" }], take: 6,
      select: { id: true, number: true, date: true, narration: true, status: true, totalDebit: true },
    }),
    prisma.payment.findMany({
      orderBy: [{ date: "desc" }, { id: "desc" }], take: 6,
      select: { id: true, number: true, date: true, direction: true, amount: true, mode: true, party: { select: { name: true } } },
    }),
    prisma.payment.groupBy({
      by: ["direction"], where: { date: { gte: cur.start, lt: cur.end }, mode: { not: "TDS" } }, _sum: { amount: true }, _count: { _all: true },
    }),
    prisma.journalEntry.count({ where: { status: "DRAFT" } }),
    opts.tds ? tdsPendingTile(now) : Promise.resolve(null),
    opts.advances ? openAdvancesTile() : Promise.resolve(null),
  ]);

  const { cash, bank } = cashAndBank(ledger);
  const receivable = r2(invoices.reduce((s, i) => s + i.outstanding, 0));
  const payable = r2(bills.reduce((s, b) => s + b.outstanding, 0));

  const aging = buildReceivablesAging(invoices, now);
  const payAging: Record<ReceivablesAgingBucket, number> = { "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
  for (const b of bills) payAging[ageBucket(invoiceAgeDays(b, now))] += b.outstanding;

  const gross = (e: { amount: unknown; taxAmount: unknown }) => num(e.amount) + num(e.taxAmount);
  const expenseCats = topBy(expCur, (e) => e.category, (e) => e.category, gross, 8);
  const expenseCatsQuarter = topBy(expQuarter, (e) => e.category, (e) => e.category, gross, 8);

  const expenseAccounts = [...ledgerCur.values()]
    .filter((a) => a.type === "EXPENSE" && a.balance > 0.005)
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 8);

  const incomeTrend = sumByMonth(months, plLines.filter((l) => l.account.type === "INCOME"), (l) => l.journalEntry.date, (l) => num(l.credit) - num(l.debit));
  const expenseTrend = sumByMonth(months, plLines.filter((l) => l.account.type === "EXPENSE"), (l) => l.journalEntry.date, (l) => num(l.debit) - num(l.credit));

  const payBy = new Map<string, { amount: number; count: number }>(payMonth.map((g) => [g.direction, { amount: r2(num(g._sum.amount)), count: g._count._all }]));

  return {
    money: {
      cash: sumBalances(cash), bank: sumBalances(bank), cashAccounts: cash, bankAccounts: bank,
      receivable, receivableCount: invoices.filter((i) => i.kind !== "OPENING").length, overdueReceivable: r2(invoices.filter((i) => i.overdue).reduce((s, i) => s + i.outstanding, 0)),
      payable, payableCount: bills.filter((b) => b.kind !== "OPENING").length, overduePayable: r2(bills.filter((b) => b.overdue).reduce((s, b) => s + b.outstanding, 0)),
      dueSoonPayable: r2(bills.filter((b) => b.dueSoon).reduce((s, b) => s + b.outstanding, 0)),
    },
    pnl: { cur: pnl(ledgerCur), prev: pnl(ledgerPrev) },
    gst: { cur: gst(ledgerCur), prev: gst(ledgerPrev), balance: gst(ledger) },
    receivableAging: RECEIVABLES_AGING_BUCKETS.map((b) => ({ label: `${b} days`, value: aging.totals[b], color: AGING_COLORS[b] })),
    payableAging: RECEIVABLES_AGING_BUCKETS.map((b) => ({ label: `${b} days`, value: r2(payAging[b]), color: AGING_COLORS[b] })),
    topDebtors: aging.byParty.slice(0, 5),
    expenseCats, expenseCatsQuarter,
    expenseMonthTotal: r2(expCur.reduce((s, e) => s + gross(e), 0)),
    expenseAccounts,
    trend: months.map((m, i) => ({ label: m.label, values: [incomeTrend[i], expenseTrend[i]] })),
    receipts: payBy.get("RECEIPT") ?? { amount: 0, count: 0 },
    paymentsOut: payBy.get("PAYMENT") ?? { amount: 0, count: 0 },
    journals, payments, draftJournals,
    /** null unless requested (opts.tds / opts.advances). */
    tdsPending, openAdvances,
    overdueInvoices: invoices.filter((i) => i.overdue).length,
    overdueBills: bills.filter((b) => b.overdue).length,
    dueSoonBills: bills.filter((b) => b.dueSoon).length,
  };
}
