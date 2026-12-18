import { invoiceAgeDays, invoiceOutstanding } from "./invoice";

export const RECEIVABLES_AGING_BUCKETS = ["0-30", "31-60", "61-90", "90+"] as const;
export type ReceivablesAgingBucket = (typeof RECEIVABLES_AGING_BUCKETS)[number];

export type ReceivablesAgingInvoice = {
  id: number;
  number: string;
  date: Date | string;
  dueDate?: Date | string | null;
  total: number | string | { toString(): string };
  amountPaid: number | string | { toString(): string };
  amountReturned: number | string | { toString(): string };
  party: { name: string };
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
};

export type ReceivablesAgingPartyRow = { party: string; total: number } & Record<ReceivablesAgingBucket, number>;

const r2 = (value: number) => Math.round(value * 100) / 100;
const emptyBuckets = (): Record<ReceivablesAgingBucket, number> => ({ "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0 });

/** Single due-date/net-return aging definition for HTML, JSON and CSV consumers. */
export function buildReceivablesAging(
  invoices: ReceivablesAgingInvoice[],
  asOf: Date = new Date(),
): {
  rows: ReceivablesAgingRow[];
  byParty: ReceivablesAgingPartyRow[];
  totals: Record<ReceivablesAgingBucket, number>;
  grand: number;
} {
  const rows = invoices.flatMap((invoice): ReceivablesAgingRow[] => {
    const outstanding = invoiceOutstanding(invoice);
    if (outstanding <= 0.005) return [];
    const age = invoiceAgeDays(invoice, asOf);
    const bucket: ReceivablesAgingBucket = age <= 30 ? "0-30" : age <= 60 ? "31-60" : age <= 90 ? "61-90" : "90+";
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
    }];
  }).sort((a, b) => b.age - a.age || a.id - b.id);

  const partyMaps = new Map<string, Record<ReceivablesAgingBucket, number>>();
  const totals = emptyBuckets();
  for (const row of rows) {
    const party = partyMaps.get(row.party) ?? emptyBuckets();
    party[row.bucket] = r2(party[row.bucket] + row.outstanding);
    totals[row.bucket] = r2(totals[row.bucket] + row.outstanding);
    partyMaps.set(row.party, party);
  }
  const byParty = [...partyMaps.entries()].map(([party, cells]): ReceivablesAgingPartyRow => ({
    party,
    ...cells,
    total: r2(Object.values(cells).reduce((sum, value) => sum + value, 0)),
  })).sort((a, b) => b.total - a.total || a.party.localeCompare(b.party));

  return { rows, byParty, totals, grand: r2(Object.values(totals).reduce((sum, value) => sum + value, 0)) };
}
