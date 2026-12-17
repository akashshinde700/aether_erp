import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { can } from "@/lib/permissions";
import { PageHeader } from "@/components/ui";
import { fmtMoney } from "@/lib/format";

export const dynamic = "force-dynamic";

const BUCKETS = ["0-30", "31-60", "61-90", "90+"] as const;

/** Receivables aging (UTech ReceivablesAgingPage parity): every issued
 *  invoice's outstanding amount slotted by days-since-invoice-date. */
export default async function ReceivablesAgingPage() {
  const me = await getSessionUser();
  if (!me) redirect("/login");
  if (!can(me.role, "reports", "read")) {
    return (
      <div>
        <PageHeader title="Receivables Aging" />
        <p className="rounded-xl bg-white p-6 text-sm text-slate-500 ring-1 ring-slate-200">Your role ({me.role}) cannot read reports.</p>
      </div>
    );
  }
  const invoices = await prisma.salesInvoice.findMany({
    where: { status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] } },
    include: { party: true },
    orderBy: { date: "asc" },
  });
  const now = Date.now();
  const rows = invoices
    .map((inv) => {
      const outstanding = Math.round((Number(inv.total) - Number(inv.amountPaid)) * 100) / 100;
      const age = Math.floor((now - new Date(inv.date).getTime()) / 86400000);
      const bucket = age <= 30 ? BUCKETS[0] : age <= 60 ? BUCKETS[1] : age <= 90 ? BUCKETS[2] : BUCKETS[3];
      return {
        number: inv.number, party: inv.party.name,
        date: new Date(inv.date).toISOString().slice(0, 10),
        total: Number(inv.total), paid: Number(inv.amountPaid), outstanding, age, bucket,
      };
    })
    .filter((r) => r.outstanding > 0.005)
    .sort((a, b) => b.age - a.age);

  const byParty = new Map<string, Record<string, number>>();
  const totals: Record<string, number> = { "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
  for (const r of rows) {
    const p = byParty.get(r.party) ?? { "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
    p[r.bucket] = Math.round((p[r.bucket] + r.outstanding) * 100) / 100;
    totals[r.bucket] = Math.round((totals[r.bucket] + r.outstanding) * 100) / 100;
    byParty.set(r.party, p);
  }
  const partyRows = [...byParty.entries()]
    .map(([party, cells]) => ({ party, ...cells, total: Object.values(cells).reduce((s, x) => s + x, 0) }))
    .sort((a, b) => b.total - a.total);
  const grand = Object.values(totals).reduce((s, x) => s + x, 0);

  return (
    <div className="space-y-5">
      <PageHeader title="Receivables Aging" subtitle="Outstanding invoice amounts bucketed by days since the invoice date — the UTech report this ERP was missing" />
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
            {partyRows.length === 0 && <tr><td colSpan={6} className="px-3 py-8 text-center text-sm text-slate-400">Nothing outstanding — every issued invoice is fully paid.</td></tr>}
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
              <th className="px-3 py-2 text-left">Date</th>
              <th className="px-3 py-2 text-right">Total</th>
              <th className="px-3 py-2 text-right">Paid</th>
              <th className="px-3 py-2 text-right">Outstanding</th>
              <th className="px-3 py-2 text-right">Age</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => (
              <tr key={r.number}>
                <td className="px-3 py-2 text-sm"><a href={`/invoices`} className="font-medium text-indigo-700 hover:underline">{r.number}</a></td>
                <td className="px-3 py-2 text-sm">{r.party}</td>
                <td className="px-3 py-2 text-sm">{r.date}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(r.total)}</td>
                <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(r.paid)}</td>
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
