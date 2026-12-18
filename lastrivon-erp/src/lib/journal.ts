import { prisma, type DbClient } from "./db";
import { nextNumber } from "./numbering";
import { HttpError } from "./api";

/**
 * Double-entry general ledger: every journal posts strictly balanced and
 * accepts an optional Prisma transaction client `db`.
 *
 * GRN vs Vendor Bill clearing:
 *   GRN accept:             Dr Stock (1300) / Cr GRN Clearing (2110)
 *   GRN-linked Vendor Bill: Dr GRN Clearing (2110) [+ variance to 5100]
 *                           Dr Input GST (1305) / Cr Creditors (2100)
 *   Direct Vendor Bill:     Dr Stock (1300) + Dr Input GST (1305) / Cr Creditors (2100)
 */
export const ACC = {
  Cash: "1005",
  Debtors: "1100",
  Bank: "1200",
  Stock: "1300",
  InputGST: "1305",
  Creditors: "2100",
  GrnClearing: "2110",
  OutputCGST: "2210",
  OutputSGST: "2220",
  OutputIGST: "2230",
  Sales: "4100",
  Purchases: "5100",
  JobworkCharges: "5110",
  RoundOff: "5790",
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

export async function postJournal(
  date: Date,
  narration: string,
  lines: JLine[],
  db: DbClient = prisma,
) {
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

/** Sales invoice issued: Dr Debtors (total), Cr Sales (subtotal - discount), Cr Output GST, +/- Round Off. */
export async function autoJournalInvoice(
  inv: {
    number: string;
    date: Date;
    subtotal: number;
    discount?: number;
    roundOff?: number;
    cgst: number;
    sgst: number;
    igst: number;
    total: number;
  },
  db: DbClient = prisma,
) {
  const netSales = r2(inv.subtotal - (inv.discount ?? 0));
  const roundOff = r2(inv.roundOff ?? 0);
  const lines: JLine[] = [{ accountCode: ACC.Debtors, debit: r2(inv.total) }];
  if (netSales > 0) lines.push({ accountCode: ACC.Sales, credit: netSales });
  if (inv.cgst > 0) lines.push({ accountCode: ACC.OutputCGST, credit: r2(inv.cgst) });
  if (inv.sgst > 0) lines.push({ accountCode: ACC.OutputSGST, credit: r2(inv.sgst) });
  if (inv.igst > 0) lines.push({ accountCode: ACC.OutputIGST, credit: r2(inv.igst) });
  if (roundOff > 0) lines.push({ accountCode: ACC.RoundOff, credit: roundOff });
  if (roundOff < 0) lines.push({ accountCode: ACC.RoundOff, debit: Math.abs(roundOff) });
  return postJournal(inv.date, `Sales invoice ${inv.number} issued`, lines, db);
}

/** Payment received: Dr Cash/Bank, Cr Debtors. Payment made: Dr Creditors, Cr Cash/Bank. */
export async function autoJournalPayment(
  p: {
    number: string;
    date: Date;
    direction: "RECEIPT" | "PAYMENT";
    amount: number;
    mode?: string;
  },
  db: DbClient = prisma,
) {
  const liquidity = p.mode === "CASH" ? ACC.Cash : ACC.Bank;
  const amt = r2(p.amount);
  const lines: JLine[] =
    p.direction === "RECEIPT"
      ? [{ accountCode: liquidity, debit: amt }, { accountCode: ACC.Debtors, credit: amt }]
      : [{ accountCode: ACC.Creditors, debit: amt }, { accountCode: liquidity, credit: amt }];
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
    raw.push({ accountCode: ACC.Stock, debit: subtotal });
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

/** Vendor bill posted: clears GRN Clearing when linked to a GRN, otherwise debits Stock. */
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
