import { fmtDuration } from "@/lib/oee";

export type ParetoView = { key: string; label: string; minutes: number; count: number; pct: number; cumulativePct: number; vital: boolean };

const VITAL = "#4f46e5";
const REST = "#94a3b8";

/**
 * Downtime Pareto as ranked bars on one axis (share of unplanned downtime), with minutes, share and
 * the running total printed beside each bar; the "vital few" that make up 80 % are in the series
 * colour, the rest in grey. No second axis: the cumulative share is printed, not drawn.
 */
export function ParetoBars({ rows, empty = "No unplanned downtime recorded in this period." }: { rows: ParetoView[]; empty?: string }) {
  if (rows.length === 0) return <p className="py-6 text-center text-sm text-slate-400">{empty}</p>;
  const max = Math.max(...rows.map((r) => r.pct), 1);
  return (
    <div>
      <ul className="space-y-2.5">
        {rows.map((r, i) => (
          <li key={r.key} className="grid grid-cols-[minmax(7rem,10rem)_1fr_auto] items-center gap-3 text-sm"
            title={`${r.label}: ${fmtDuration(r.minutes)} in ${r.count} stop(s) · ${r.pct}% of unplanned downtime · ${r.cumulativePct}% cumulative`}>
            <span className="truncate text-slate-700">
              <span className="mr-1 text-xs tabular-nums text-slate-400">{i + 1}.</span>{r.label}
            </span>
            <span className="h-3 rounded bg-slate-100" aria-hidden>
              <span className="block h-3 rounded" style={{ width: `${Math.max(2, (r.pct / max) * 100)}%`, background: r.vital ? VITAL : REST }} />
            </span>
            <span className="whitespace-nowrap text-right text-xs tabular-nums text-slate-600">
              <b className="font-semibold text-slate-800">{fmtDuration(r.minutes)}</b> · {r.pct}% · cum. {r.cumulativePct}%
              <span className="ml-1 text-slate-400">({r.count})</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-3 flex items-center gap-2 text-[11px] text-slate-500">
        <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: VITAL }} aria-hidden /> Vital few (first 80 % of the loss)
        <span className="ml-2 inline-block h-2.5 w-2.5 rounded-sm" style={{ background: REST }} aria-hidden /> Others
      </p>
    </div>
  );
}
