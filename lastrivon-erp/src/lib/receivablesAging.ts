import { invoiceOutstanding } from "./invoice";
import { AGING_BUCKETS, agingOf, buildAging, type AgingBucket, type AgingTotals } from "./aging";

/** The shared aging buckets (lib/aging.ts): receivables and payables use the same ones. */
export const RECEIVABLES_AGING_BUCKETS = AGING_BUCKETS;
export type ReceivablesAgingBucket = AgingBucket;

export type ReceivablesAgingInvoice = {
  id: number;
  number: string;
  date: Date | string;
  dueDate?: Date | string | null;
  total: number | string | { toString(): string };
  amountPaid: number | string | { toString(): string };
  amountReturned: number | string | { toString(): string };
  amountCredited?: number | string | { toString(): string } | null;
  party: { name: string };
  partyId?: number | null;
};

export type ReceivablesAgingRow = {
  id: number;
  number: string;
  party: string;
  date: Date;
  dueDate: Date | null;
  total: number;
  paid: number;
  returned: number;
  outstanding: number;
  age: number;
  bucket: ReceivablesAgingBucket;
  /** Due after the as-of day (still counted in the "0-30" bucket). */
  notDue: boolean;
};

export type ReceivablesAgingPartyRow = { party: string; total: number; notDue: number } & Record<ReceivablesAgingBucket, number>;

/**
 * Single due-date/net-return aging definition for HTML, JSON and CSV consumers (invoices only; the
 * ledger-reconciled report with openings and advances is loadLedgerAging in lib/aging.ts).
 * Ages are whole IST days from the due date (invoice-date fallback) to `asOf`.
 */
export function buildReceivablesAging(
  invoices: ReceivablesAgingInvoice[],
  asOf: Date = new Date(),
): {
  rows: ReceivablesAgingRow[];
  byParty: ReceivablesAgingPartyRow[];
  totals: AgingTotals;
  grand: number;
} {
  const rows = invoices.flatMap((invoice): ReceivablesAgingRow[] => {
    const outstanding = invoiceOutstanding(invoice);
    if (outstanding <= 0.005) return [];
    const { age, bucket, notDue } = agingOf(invoice.dueDate ?? invoice.date, asOf);
    return [{
      id: invoice.id,
      number: invoice.number,
      party: invoice.party.name,
      date: new Date(invoice.date),
      dueDate: invoice.dueDate ? new Date(invoice.dueDate) : null,
      total: Number(invoice.total),
      paid: Number(invoice.amountPaid),
      returned: Number(invoice.amountReturned),
      outstanding,
      age,
      bucket,
      notDue,
    }];
  }).sort((a, b) => b.age - a.age || a.id - b.id);

  const agg = buildAging(rows.map((row) => ({ party: row.party, outstanding: row.outstanding, bucket: row.bucket, notDue: row.notDue })));
  const byParty: ReceivablesAgingPartyRow[] = agg.byParty.map((p) => ({
    party: p.party,
    "0-30": p["0-30"],
    "31-60": p["31-60"],
    "61-90": p["61-90"],
    "90+": p["90+"],
    notDue: p.notDue,
    total: p.total,
  }));
  return { rows, byParty, totals: agg.totals, grand: agg.grand };
}
