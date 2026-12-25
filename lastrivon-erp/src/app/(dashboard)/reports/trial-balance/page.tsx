import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { resolvePeriod, trialBalanceData } from "@/server/api/reports";
import { ReportError, ReportFilter, fyOptions, loadReport, periodInput, qs } from "./PeriodFilter";

export const dynamic = "force-dynamic";

const amt = (v: number) => (Math.abs(v) < 0.005 ? "" : fmtMoney(v));

/**
 * Period trial balance over POSTED journals: opening, movement and closing per account. Income
 * and expense accounts restart each financial year; earlier years' result is one equity row.
 */
export default async function TrialBalancePage({ searchParams }: { searchParams: Promise<{ fy?: string; from?: string; to?: string }> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const input = periodInput(sp);
  const { data: tb, error } = await loadReport(async () => trialBalanceData(prisma, await resolvePeriod(input, prisma)));
  const fys = await fyOptions(prisma);

  return (
    <div>
      <PageHeader
        title="Trial Balance"
        subtitle={tb ? `${fmtDate(tb.period.from)} – ${fmtDate(tb.period.to)} · FY ${tb.period.fy} · posted journals, Dr must equal Cr` : "Posted journals, Dr must equal Cr"}
        actions={tb && (
          <span className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ${tb.balanced ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : "bg-rose-50 text-rose-700 ring-rose-200"}`}>
            {tb.balanced ? "Balanced" : `Out of balance — difference ${fmtMoney(tb.difference)}`}
          </span>
        )}
      />
      <ReportFilter
        fields={[
          { name: "fy", label: "Financial year", type: "select", value: input.fy ?? "", options: fys },
          { name: "from", label: "From", type: "date", value: input.from ?? tb?.period.from },
          { name: "to", label: "To", type: "date", value: input.to ?? tb?.period.to },
        ]}
        csvHref={`/api/reports/trial-balance${qs({ ...input, format: "csv" })}`}
        print
        resetHref="/reports/trial-balance"
      />
      {error && <ReportError message={error} />}
      {tb && (
        <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <table className="min-w-full divide-y divide-slate-100 text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2.5">Code</th>
                <th className="px-4 py-2.5">Account</th>
                <th className="px-4 py-2.5">Type</th>
                <th className="px-4 py-2.5 text-right">Opening Dr</th>
                <th className="px-4 py-2.5 text-right">Opening Cr</th>
                <th className="px-4 py-2.5 text-right">Debit</th>
                <th className="px-4 py-2.5 text-right">Credit</th>
                <th className="px-4 py-2.5 text-right">Closing Dr</th>
                <th className="px-4 py-2.5 text-right">Closing Cr</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {tb.rows.map((r) => (
                <tr key={r.accountId ?? r.name} className="hover:bg-slate-50/60">
                  <td className="px-4 py-2.5 font-mono text-xs text-slate-500">{r.code || "—"}</td>
                  <td className="px-4 py-2.5 font-medium text-slate-800">
                    {r.accountId ? (
                      <a href={`/reports/general-ledger${qs({ accountId: r.accountId, from: tb.period.from, to: tb.period.to })}`} className="hover:text-indigo-700 hover:underline">{r.name}</a>
                    ) : (
                      <span className="italic">{r.name}</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-slate-400">{r.type}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{amt(r.openingDr)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{amt(r.openingCr)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{amt(r.debit)}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{amt(r.credit)}</td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{amt(r.closingDr)}</td>
                  <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{amt(r.closingCr)}</td>
                </tr>
              ))}
              {tb.rows.length === 0 && (
                <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400">No posted journals in or before this period.</td></tr>
              )}
            </tbody>
            <tfoot className="bg-slate-50 font-semibold text-slate-800">
              <tr>
                <td className="px-4 py-2.5" colSpan={3}>Total</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(tb.totals.openingDr)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(tb.totals.openingCr)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(tb.totals.debit)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(tb.totals.credit)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(tb.totals.closingDr)}</td>
                <td className="px-4 py-2.5 text-right tabular-nums">{fmtMoney(tb.totals.closingCr)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
