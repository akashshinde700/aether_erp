import { prisma } from "./db";
import { nextNumber } from "./numbering";

/**
 * Double-entry general ledger (ERPNext pattern): a journal posts only when
 * debits equal credits. Business events (invoice issue, payment, GRN accept)
 * auto-post balanced journals against the mapped accounts below.
 */
export const ACC = {
  Debtors: "1100",
  Bank: "1200",
  Stock: "1300",
  InputGST: "1305",
  Creditors: "2100",
  OutputCGST: "2210",
  OutputSGST: "2220",
  OutputIGST: "2230",
  Sales: "4100",
};

export type JLine = { accountCode: string; debit?: number; credit?: number; notes?: string };

async function acc(code: string) {
  const a = await prisma.account.findUnique({ where: { code } });
  if (!a) throw new Error(`Chart of accounts missing code ${code} (seed the COA)`);
  return a;
}

export async function postJournal(date: Date, narration: string, lines: JLine[]) {
  const prepared = [];
  for (const l of lines) {
    if (!l.debit && !l.credit) continue;
    const account = await acc(l.accountCode);
    prepared.push({ accountId: account.id, debit: Number(l.debit ?? 0), credit: Number(l.credit ?? 0), notes: l.notes });
  }
  const totalDebit = prepared.reduce((s, l) => s + l.debit, 0);
  const totalCredit = prepared.reduce((s, l) => s + l.credit, 0);
  const drift = Math.abs(totalDebit - totalCredit);
  if (drift > 0.01) {
    throw new Error(`Journal is not balanced: debits ${totalDebit.toFixed(2)} vs credits ${totalCredit.toFixed(2)}`);
  }
  const number = await nextNumber("JE");
  return prisma.journalEntry.create({
    data: {
      number,
      date,
      narration,
      status: "POSTED",
      totalDebit: Math.round(totalDebit * 100) / 100,
      totalCredit: Math.round(totalCredit * 100) / 100,
      lines: { create: prepared },
    },
  });
}

/** Sales invoice issued: Dr Debtors (total), Cr Sales (subtotal), Cr Output GST (cgst/sgst or igst). */
export async function autoJournalInvoice(inv: {
  number: string; date: Date; subtotal: number; cgst: number; sgst: number; igst: number; total: number;
}) {
  const lines: JLine[] = [
    { accountCode: ACC.Debtors, debit: inv.total },
    { accountCode: ACC.Sales, credit: inv.subtotal },
  ];
  if (inv.cgst > 0) lines.push({ accountCode: ACC.OutputCGST, credit: inv.cgst });
  if (inv.sgst > 0) lines.push({ accountCode: ACC.OutputSGST, credit: inv.sgst });
  if (inv.igst > 0) lines.push({ accountCode: ACC.OutputIGST, credit: inv.igst });
  return postJournal(inv.date, `Sales invoice ${inv.number} issued`, lines);
}

/** Payment received: Dr Bank, Cr Debtors. Payment made: Dr Creditors, Cr Bank. */
export async function autoJournalPayment(p: {
  number: string; date: Date; direction: "RECEIPT" | "PAYMENT"; amount: number;
}) {
  const lines: JLine[] =
    p.direction === "RECEIPT"
      ? [{ accountCode: ACC.Bank, debit: p.amount }, { accountCode: ACC.Debtors, credit: p.amount }]
      : [{ accountCode: ACC.Creditors, debit: p.amount }, { accountCode: ACC.Bank, credit: p.amount }];
  return postJournal(p.date, `Payment ${p.number} (${p.direction.toLowerCase()})`, lines);
}

/** GRN accepted: Dr Stock + Dr Input GST, Cr Creditors. */
export async function autoJournalGrn(g: {
  number: string; date: Date; subtotal: number; tax: number; total: number;
}) {
  const lines: JLine[] = [
    { accountCode: ACC.Stock, debit: g.subtotal },
    { accountCode: ACC.InputGST, debit: g.tax },
    { accountCode: ACC.Creditors, credit: g.total },
  ];
  return postJournal(g.date, `Goods receipt ${g.number} accepted`, lines);
}

/** Vendor bill posted (purchase invoice): Dr Stock + Dr Input GST, Cr Creditors. */
export async function autoJournalVendorBill(vb: {
  number: string; date: Date; subtotal: number; gstTotal: number; total: number;
}) {
  const lines: JLine[] = [
    { accountCode: ACC.Stock, debit: vb.subtotal },
    { accountCode: ACC.InputGST, debit: vb.gstTotal },
    { accountCode: ACC.Creditors, credit: vb.total },
  ];
  return postJournal(vb.date, `Vendor bill ${vb.number} posted`, lines);
}
