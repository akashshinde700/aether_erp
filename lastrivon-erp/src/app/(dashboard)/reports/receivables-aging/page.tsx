import Link from "next/link";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { fmtMoney } from "@/lib/format";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { buildReceivablesAging, RECEIVABLES_AGING_BUCKETS as BUCKETS } from "@/lib/receivablesAging";

export const dynamic = "force-dynamic";

/** Open invoice value by days past due (invoice-date fallback), net of processed returns. */
export default async function ReceivablesAgingPage() {
  await requirePageAccess("reports");
  const invoices = await prisma.salesInvoice.findMany({
    where: { status: { in: POSTED_INVOICE_STATUSES } },
    include: { party: true },
    orderBy: { date: "asc" },
  });
  const { rows, byParty: partyRows, totals, grand } = buildReceivablesAging(invoices);

  return (
    <div className="space-y-5">
      <PageHeader title="Receivables Aging" subtitle="Days past due (invoice-date fallback) · outstanding = total − receipts − processed returns"
        actions={<Link href="/api/reports/receivables-aging?format=csv" prefetch={false} className="rounded-md bg-white px-3 py-2 text-sm font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">Export CSV</Link>} />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {BUCKETS.map((b) => (
          <div key={b} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{b} days</div>
            <div className={`mt-1 text-lg font-bold ${b === "90+" ? "text-rose-600" : "text-slate-900"}`}>{fmtMoney(totals[b])}</div>
          </div>
        ))}
        <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Total outstanding</div>
          <div className="mt-1 text-lg font-bold text-indigo-700">{fmtMoney(grand)}</div>
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">By customer</div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Customer</th>
              {BUCKETS.map((b) => <th key={b} className="px-3 py-2 text-right">{b}</th>)}
              <th className="px-3 py-2 text-right">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {partyRows.map((p) => (
              <tr key={p.party} className="hover:bg-indigo-50/30">
                <td className="px-3 py-2 text-sm font-medium text-slate-800">{p.party}</td>
                {BUCKETS.map((b) => (
                  <td key={b} className={`px-3 py-2 text-right text-sm tabular-nums ${p[b] > 0 ? (b === "90+" ? "font-semibold text-rose-600" : "text-slate-700") : "text-slate-300"}`}>
                    {p[b] > 0 ? fmtMoney(p[b]) : "—"}
                  </td>
                ))}
                <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums">{fmtMoney(p.total)}</td>
              </tr>
            ))}
            {partyRows.length === 0 && <tr><td colSpan={6} className="px-3 py-8 text-center text-sm text-slate-400">No open receivables — posted invoices are fully paid or returned.</td></tr>}
          </tbody>
          <tfoot>
            <tr className="border-t border-slate-200 bg-slate-50 text-sm font-bold">
              <td className="px-3 py-2">Total</td>
              {BUCKETS.map((b) => <td key={b} className="px-3 py-2 text-right tabular-nums">{fmtMoney(totals[b])}</td>)}
              <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(grand)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Open invoices ({rows.length})</div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Invoice</th>
              <th className="px-3 py-2 text-left">Customer</th>
              <th className="px-3 py-2 text-left">Invoice date</th>
              <th className="px-3 py-2 text-left">Due date</th>
              <th className="px-3 py-2 text-right">Total</th>
              <th className="px-3 py-2 text-right">Paid</th>
              <th className="px-3 py-2 text-right">Returned</th>
              <th className="px-3 py-2 text-right">Outstanding</th>
              <th className="px-3 py-2 text-right">Age</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => (
              <tr key={r.number}>
                <td className="px-3 py-2 text-sm"><Link href={`/invoices/${r.id}`} className="font-medium text-indigo-700 hover:underline">{r.number}</Link></td>
                <td className="px-3 py-2 text-sm">{r.party}</td>
                <td className="px-3 py-2 text-sm">{r.date.toISOString().slice(0, 10)}</td>
                <td className="px-3 py-2 text-sm">{r.dueDate ? r.dueDate.toISOString().slice(0, 10) : "—"}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(r.total)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(r.paid)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(r.returned)}</td>
                <td className="px-3 py-2 text-right text-sm font-semibold tabular-nums">{fmtMoney(r.outstanding)}</td>
                <td className={`px-3 py-2 text-right text-sm tabular-nums ${r.bucket === "90+" ? "font-bold text-rose-600" : ""}`}>{r.age}d · {r.bucket}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
