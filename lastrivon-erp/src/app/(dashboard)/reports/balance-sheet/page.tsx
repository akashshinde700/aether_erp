import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { balanceSheetData, type BalanceSheetSection } from "@/server/api/reports";
import { ReportError, ReportFilter, loadReport, qs } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

function Section({ section }: { section: BalanceSheetSection }) {
  return (
    <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200 print:break-inside-avoid print:shadow-none">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <span className="text-sm font-semibold text-slate-800">{section.label}</span>
        <span className="text-sm font-bold tabular-nums text-slate-900">{fmtMoney(section.total)}</span>
      </div>
      <table className="min-w-full text-sm">
        <tbody className="divide-y divide-slate-50">
          {section.groups.map((g) => [
            <tr key={`g-${g.group}`} className="bg-slate-50/70">
              <td className="px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500" colSpan={2}>{g.group}</td>
              <td className="px-4 py-2 text-right text-xs font-semibold tabular-nums text-slate-500">{fmtMoney(g.total)}</td>
            </tr>,
            ...g.lines.map((l) => (
              <tr key={`${g.group}-${l.accountId ?? l.name}`}>
                <td className="px-4 py-2 font-mono text-xs text-slate-400">{l.code}</td>
                <td className={`px-4 py-2 ${l.accountId ? "text-slate-700" : "italic text-slate-600"}`}>{l.name}</td>
                <td className={`px-4 py-2 text-right tabular-nums ${l.amount < 0 ? "text-rose-600" : ""}`}>{fmtMoney(l.amount)}</td>
              </tr>
            )),
          ])}
          {section.groups.length === 0 && (
            <tr><td colSpan={3} className="px-4 py-6 text-center text-slate-400">No balances.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Balance sheet on a date: assets against liabilities and equity, this year's profit included in equity. */
export default async function BalanceSheetPage({ searchParams }: { searchParams: Promise<{ asOf?: string }> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const asOf = sp.asOf?.trim() || todayISO();
  const { data: bs, error } = await loadReport(() => balanceSheetData(prisma, asOf));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Balance Sheet"
        subtitle={bs ? `As on ${fmtDate(bs.asOf)} · FY ${bs.fy} · posted journals, grouped by account type and parent` : "Posted journals, grouped by account type and parent"}
        actions={bs && (
          <span className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ${bs.balanced ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : "bg-rose-50 text-rose-700 ring-rose-200"}`}>
            {bs.balanced ? "Balanced" : `Difference ${fmtMoney(bs.difference)}`}
          </span>
        )}
      />
      <ReportFilter
        fields={[{ name: "asOf", label: "As on", type: "date", value: asOf }]}
        csvHref={`/api/reports/balance-sheet${qs({ asOf, format: "csv" })}`}
        print
        resetHref="/reports/balance-sheet"
      />
      {error && <ReportError message={error} />}
      {bs && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 print:grid-cols-2">
          <div className="space-y-5">
            <Section section={bs.assets} />
            <div className="flex items-center justify-between rounded-xl bg-slate-900 px-4 py-3 text-sm font-semibold text-white print:bg-white print:text-slate-900 print:ring-1 print:ring-slate-300">
              <span>Total assets</span>
              <span className="tabular-nums">{fmtMoney(bs.totalAssets)}</span>
            </div>
          </div>
          <div className="space-y-5">
            <Section section={bs.liabilities} />
            <Section section={bs.equity} />
            <div className="flex items-center justify-between rounded-xl bg-slate-900 px-4 py-3 text-sm font-semibold text-white print:bg-white print:text-slate-900 print:ring-1 print:ring-slate-300">
              <span>Total liabilities and equity</span>
              <span className="tabular-nums">{fmtMoney(bs.totalLiabilitiesEquity)}</span>
            </div>
          </div>
        </div>
      )}
      {bs && (
        <p className="text-xs text-slate-400">
          Income and expense accounts are not listed: this year&apos;s profit to date ({fmtMoney(bs.currentProfit)}) and earlier years&apos; result ({fmtMoney(bs.priorProfit)}) are shown inside equity.
        </p>
      )}
    </div>
  );
}
