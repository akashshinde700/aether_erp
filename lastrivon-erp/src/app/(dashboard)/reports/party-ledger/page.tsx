import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtMoney, fmtDate } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import Link from "next/link";

export const dynamic = "force-dynamic";

/** Customer statement with posted invoices, allocated/unallocated receipts, returns, credit/debit notes, and aging. */
export default async function PartyLedgerPage({ searchParams }: { searchParams: Promise<{ partyId?: string }> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const parties = await prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" } });
  const requestedId = sp.partyId ? Number(sp.partyId) : parties[0]?.id;
  const party = parties.find((p) => p.id === requestedId) ?? parties[0];

  if (!party) {
    return (
      <div className="space-y-5">
        <PageHeader title="Party Ledger" subtitle="Customer statements with aging" />
        <p className="rounded-xl bg-white p-6 text-sm text-slate-400 shadow-sm ring-1 ring-slate-200">No customers yet.</p>
      </div>
    );
  }
  const partyId = party.id;

  const [invoices, unallocatedReceipts, salesReturns, notes] = await Promise.all([
    prisma.salesInvoice.findMany({
      where: { partyId, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] } },
      include: { payments: true },
      orderBy: { date: "asc" },
    }),
    prisma.payment.findMany({
      where: { partyId, invoiceId: null, direction: "RECEIPT" },
      orderBy: { date: "asc" },
    }),
    prisma.salesReturn.findMany({
      where: { partyId, status: { notIn: ["DRAFT", "CANCELLED"] } },
      orderBy: { date: "asc" },
    }),
    prisma.creditDebitNote.findMany({
      where: { partyId, status: { not: "CANCELLED" }, refType: { not: "JOBWORK" } },
      orderBy: { date: "asc" },
    }),
  ]);

  type Row = { date: Date; ref: string; kind: string; debit: number; credit: number; href?: string };
  const rows: Row[] = [];
  for (const inv of invoices) {
    rows.push({ date: inv.date, ref: `Invoice ${inv.number}`, kind: "invoice", debit: Number(inv.total), credit: 0, href: `/invoices/${inv.id}` });
    for (const p of inv.payments) {
      rows.push({ date: p.date, ref: `Receipt ${inv.number} (${p.mode})`, kind: "receipt", debit: 0, credit: Number(p.amount) });
    }
  }
  for (const p of unallocatedReceipts) {
    rows.push({ date: p.date, ref: `On-account receipt (${p.mode})${p.reference ? ` · ${p.reference}` : ""}`, kind: "receipt", debit: 0, credit: Number(p.amount) });
  }
  for (const sr of salesReturns) {
    rows.push({ date: sr.date, ref: `Sales return ${sr.number}`, kind: "return", debit: 0, credit: Number(sr.total) });
  }
  for (const n of notes) {
    if (n.kind === "CREDIT") {
      rows.push({ date: n.date, ref: `Credit note ${n.number}`, kind: "credit_note", debit: 0, credit: Number(n.amount) });
    } else {
      rows.push({ date: n.date, ref: `Debit note ${n.number}`, kind: "debit_note", debit: Number(n.amount), credit: 0 });
    }
  }
  rows.sort((a, b) => a.date.getTime() - b.date.getTime());

  const { ledgerRows, balance } = rows.reduce<{
    ledgerRows: (Row & { balance: number })[];
    balance: number;
  }>(
    (acc, r) => {
      const next = Math.round((acc.balance + r.debit - r.credit) * 100) / 100;
      acc.ledgerRows.push({ ...r, balance: next });
      acc.balance = next;
      return acc;
    },
    { ledgerRows: [], balance: 0 },
  );

  // Aging on open amounts per issued invoice
  const now = new Date();
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, d90p: 0 };
  for (const inv of invoices) {
    const due = inv.dueDate ? new Date(inv.dueDate) : new Date(inv.date);
    const paid = inv.payments.reduce((s, p) => s + Number(p.amount), 0);
    const open = Number(inv.total) - paid;
    if (open <= 0.01) continue;
    const days = Math.floor((now.getTime() - due.getTime()) / 86400000);
    if (days <= 0) buckets.current += open;
    else if (days <= 30) buckets.d30 += open;
    else if (days <= 60) buckets.d60 += open;
    else if (days <= 90) buckets.d90 += open;
    else buckets.d90p += open;
  }
  const unappliedCredits =
    unallocatedReceipts.reduce((s, p) => s + Number(p.amount), 0) +
    salesReturns.reduce((s, r) => s + Number(r.total), 0) +
    notes.filter((n) => n.kind === "CREDIT").reduce((s, n) => s + Number(n.amount), 0);
  const outstanding = Math.max(0, Math.round(balance * 100) / 100);
  const overLimit = Boolean(party.creditLimit && outstanding > Number(party.creditLimit));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Party Ledger"
        subtitle={`${party.name}${party.gstin ? ` · ${party.gstin}` : ""}`}
        actions={
          <form className="flex items-center gap-2" action="/reports/party-ledger" method="get">
            <select name="partyId" defaultValue={partyId} className="rounded-md border-0 px-3 py-2 text-sm ring-1 ring-slate-200">
              {parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show</button>
          </form>
        }
      />

      <div className="grid gap-4 lg:grid-cols-4">
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <div className="text-xs text-slate-500">Net outstanding receivable</div>
          <div className={`text-2xl font-bold tabular-nums ${overLimit ? "text-rose-700" : "text-slate-900"}`}>{fmtMoney(outstanding)}</div>
          <div className="mt-1 text-xs text-slate-400">
            statement balance: <span className={balance < 0 ? "font-semibold text-emerald-700" : "font-semibold text-slate-600"}>{balance < 0 ? `Cr ${fmtMoney(-balance)}` : `Dr ${fmtMoney(balance)}`}</span>
            {balance < 0 ? " (credit — advance/return/refund pending)" : ""}
            {unappliedCredits > 0 ? ` · unapplied credits ${fmtMoney(unappliedCredits)}` : ""}
          </div>
          <div className="mt-1 text-xs text-slate-400">
            credit limit {party.creditLimit ? fmtMoney(Number(party.creditLimit)) : "unset"}
            {party.creditDays ? ` · ${party.creditDays} days` : ""}
            {overLimit ? <span className="ml-2 rounded bg-rose-100 px-1.5 py-0.5 font-semibold text-rose-700">over limit</span> : null}
          </div>
        </div>
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <div className="mb-2 text-xs font-medium text-slate-500">Invoice aging (gross open)</div>
          <div className="grid grid-cols-5 gap-2 text-center">
            {([
              ["Not due", buckets.current],
              ["1–30", buckets.d30],
              ["31–60", buckets.d60],
              ["61–90", buckets.d90],
              ["90+", buckets.d90p],
            ] as const).map(([label, v]) => (
              <div key={label} className={`rounded-lg px-2 py-2 ${v > 0 ? "bg-amber-50 ring-1 ring-amber-200" : "bg-slate-50"}`}>
                <div className="text-[10px] text-slate-500">{label}</div>
                <div className="text-xs font-bold tabular-nums text-slate-800">{Math.round(v / 1000)}k</div>
                <div className="text-[9px] text-slate-400">{fmtMoney(v)}</div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="min-w-full divide-y divide-slate-100 text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Date</th>
              <th className="px-4 py-2.5">Reference</th>
              <th className="px-4 py-2.5 text-right">Debit</th>
              <th className="px-4 py-2.5 text-right">Credit</th>
              <th className="px-4 py-2.5 text-right">Balance</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {ledgerRows.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-slate-400">No posted transactions.</td></tr>}
            {ledgerRows.map((r, i) => (
              <tr key={i} className="hover:bg-slate-50/60">
                <td className="px-4 py-2.5 text-slate-500">{fmtDate(r.date)}</td>
                <td className="px-4 py-2.5">
                  {r.href ? <Link href={r.href} className="font-medium text-indigo-700 hover:underline">{r.ref}</Link> :
                    <span className="font-medium text-slate-700">{r.ref}</span>}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.debit ? fmtMoney(r.debit) : "-"}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{r.credit ? fmtMoney(r.credit) : "-"}</td>
                <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{fmtMoney(r.balance)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
