import { fmtMoney } from "@/lib/format";
import type { BudgetRow } from "@/lib/pm";

/** Budget vs actual per cost head (material / labour / other / total). Server-safe. */
export function BudgetBars({ rows, compact = false }: { rows: BudgetRow[]; compact?: boolean }) {
  return (
    <ul className={compact ? "space-y-2" : "space-y-4"}>
      {rows.map((r) => {
        const used = r.budget > 0 ? Math.min(100, (r.actual / r.budget) * 100) : r.actual > 0 ? 100 : 0;
        const color = r.over ? "bg-rose-500" : r.usedPct !== null && r.usedPct >= 85 ? "bg-amber-500" : r.key === "total" ? "bg-indigo-600" : "bg-emerald-500";
        return (
          <li key={r.key} className={r.key === "total" ? "border-t border-slate-100 pt-3" : undefined}>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-sm">
              <span className={r.key === "total" ? "font-semibold text-slate-900" : "font-medium text-slate-700"}>{r.label}</span>
              <span className="tabular-nums text-slate-600">
                <span className={r.over ? "font-semibold text-rose-700" : "font-semibold text-slate-900"}>{fmtMoney(r.actual)}</span>
                <span className="text-slate-400"> of </span>
                {r.budget > 0 ? fmtMoney(r.budget) : <span className="text-slate-400">no budget</span>}
                {r.usedPct !== null && <span className={`ml-1.5 text-xs ${r.over ? "text-rose-600" : "text-slate-500"}`}>({r.usedPct}%)</span>}
              </span>
            </div>
            <div className="mt-1.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-100" role="img"
              aria-label={`${r.label}: ${fmtMoney(r.actual)} spent${r.budget > 0 ? ` of ${fmtMoney(r.budget)}` : ""}`}>
              <div className={`h-full rounded-full ${color}`} style={{ width: `${used}%` }} />
            </div>
            {!compact && r.budget > 0 && (
              <div className={`mt-1 text-xs ${r.over ? "text-rose-600" : "text-slate-500"}`}>
                {r.over ? `Over budget by ${fmtMoney(-r.variance)}` : `${fmtMoney(r.variance)} left`}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Thin progress bar with a percentage label. Server-safe. */
export function ProgressBar({ pct, tone = "indigo", label }: { pct: number; tone?: "indigo" | "emerald" | "amber" | "rose"; label?: string }) {
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  const bar = tone === "emerald" ? "bg-emerald-500" : tone === "amber" ? "bg-amber-500" : tone === "rose" ? "bg-rose-500" : "bg-indigo-600";
  return (
    <div className="flex items-center gap-2" aria-label={label ?? `${v}% done`}>
      <div className="h-2 w-full min-w-[60px] overflow-hidden rounded-full bg-slate-100">
        <div className={`h-full rounded-full ${bar}`} style={{ width: `${v}%` }} />
      </div>
      <span className="w-9 shrink-0 text-right text-xs tabular-nums text-slate-600">{v}%</span>
    </div>
  );
}
