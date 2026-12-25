import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { profitAndLossData, resolvePeriod, type StatementSide } from "@/server/api/reports";
import { ReportError, ReportFilter, Tile, fyOptions, loadReport, periodInput, qs } from "../trial-balance/PeriodFilter";

export const dynamic = "force-dynamic";

function Side({ title, side, tone, emptyText }: { title: string; side: StatementSide; tone: string; emptyText: string }) {
  return (
    <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200 print:shadow-none">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <span className="text-sm font-semibold text-slate-800">{title}</span>
        <span className={`text-sm font-bold tabular-nums ${tone}`}>{fmtMoney(side.total)}</span>
      </div>
      <table className="min-w-full text-sm">
        <tbody className="divide-y divide-slate-50">
          {side.groups.map((g) => [
            side.groups.length > 1 ? (
              <tr key={`g-${g.group}`} className="bg-slate-50/70">
                <td className="px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500" colSpan={2}>{g.group}</td>
                <td className="px-4 py-2 text-right text-xs font-semibold tabular-nums text-slate-500">{fmtMoney(g.total)}</td>
              </tr>
            ) : null,
            ...g.lines.map((l) => (
              <tr key={l.accountId ?? l.name}>
                <td className="px-4 py-2 font-mono text-xs text-slate-400">{l.code}</td>
                <td className="px-4 py-2 text-slate-700">{l.name}</td>
                <td className="px-4 py-2 text-right tabular-nums">{fmtMoney(l.amount)}</td>
              </tr>
            )),
          ])}
          {side.groups.length === 0 && (
            <tr><td colSpan={3} className="px-4 py-6 text-center text-slate-400">{emptyText}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Profit & loss for a period or financial year from POSTED journals, grouped by parent account. */
export default async function PnlPage({ searchParams }: { searchParams: Promise<{ fy?: string; from?: string; to?: string }> }) {
  await requirePageAccess("reports");
  const sp = await searchParams;
  const input = periodInput(sp);
  const { data: pl, error } = await loadReport(async () => profitAndLossData(prisma, await resolvePeriod(input, prisma)));
  const fys = await fyOptions(prisma);
  const profit = pl ? pl.netProfit >= 0 : true;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Profit & Loss"
        subtitle={pl ? `${fmtDate(pl.period.from)} – ${fmtDate(pl.period.to)} · FY ${pl.period.fy} · posted journals only` : "Posted journals only"}
      />
      <ReportFilter
        fields={[
          { name: "fy", label: "Financial year", type: "select", value: input.fy ?? "", options: fys },
          { name: "from", label: "From", type: "date", value: input.from ?? pl?.period.from },
          { name: "to", label: "To", type: "date", value: input.to ?? pl?.period.to },
        ]}
        csvHref={`/api/reports/pnl${qs({ ...input, format: "csv" })}`}
        print
        resetHref="/reports/pnl"
      />
      {error && <ReportError message={error} />}
      {pl && (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Tile label="Income" value={fmtMoney(pl.income.total)} tone="emerald" />
            <Tile label="Expenses" value={fmtMoney(pl.expenses.total)} tone="rose" />
            <Tile label={profit ? "Net profit" : "Net loss"} value={fmtMoney(Math.abs(pl.netProfit))} tone={profit ? "indigo" : "rose"} />
          </div>
          <div className="grid gap-5 lg:grid-cols-2">
            <Side title="Income" side={pl.income} tone="text-emerald-700" emptyText="No income posted in this period." />
            <Side title="Expenses" side={pl.expenses} tone="text-rose-700" emptyText="No expenses posted in this period." />
          </div>
        </>
      )}
    </div>
  );
}
