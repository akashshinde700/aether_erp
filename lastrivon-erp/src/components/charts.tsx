/** Dependency-free SVG charts for the analytics dashboards (server-safe). */

export function BarChart({ data, height = 160, color = "#4f46e5", alt = "#a5b4fc", valueFmt, labels }: {
  data: { label: string; value: number; value2?: number }[];
  height?: number; color?: string; alt?: string;
  valueFmt?: (v: number) => string;
  /** Legend names for the two series (default "this metric" / "compare"). */
  labels?: [string, string?];
}) {
  if (!data.length) return <div className="py-8 text-center text-xs text-slate-400">No data yet.</div>;
  const max = Math.max(...data.flatMap((d) => [d.value, d.value2 ?? 0]), 1);
  const barW = 100 / (data.length * (data.some((d) => d.value2 != null) ? 2.6 : 1.35));
  return (
    <div>
      <svg viewBox={`0 0 100 ${height / 4}`} preserveAspectRatio="none" className="w-full" style={{ height }}>
        {data.map((d, i) => {
          const group = data.some((x) => x.value2 != null) ? data.length : data.length * 1.35;
          const slot = 100 / group;
          const x = i * slot;
          const h1 = (d.value / max) * (height / 4 - 2);
          const h2 = d.value2 != null ? (d.value2 / max) * (height / 4 - 2) : 0;
          const w = Math.min(barW, slot * 0.42);
          return (
            <g key={d.label}>
              <rect x={x + slot * 0.14} y={height / 4 - 2 - h1} width={w} height={h1} fill={color} rx="0.4">
                <title>{`${d.label}: ${valueFmt ? valueFmt(d.value) : d.value.toLocaleString("en-IN")}`}</title>
              </rect>
              {d.value2 != null && (
                <rect x={x + slot * 0.14 + w + slot * 0.08} y={height / 4 - 2 - h2} width={w} height={h2} fill={alt} rx="0.4">
                  <title>{`${d.label}: ${valueFmt ? valueFmt(d.value2) : d.value2.toLocaleString("en-IN")}`}</title>
                </rect>
              )}
            </g>
          );
        })}
        <line x1="0" y1={height / 4 - 2} x2="100" y2={height / 4 - 2} stroke="#e2e8f0" strokeWidth="0.2" />
      </svg>
      <div className="mt-1 flex justify-between text-[9px] text-slate-400">
        {data.map((d) => <span key={d.label} className="flex-1 truncate text-center">{d.label}</span>)}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-slate-500">
        <LegendDot color={color} label={labels?.[0] ?? "this metric"} />
        {data.some((d) => d.value2 != null) && <LegendDot color={alt} label={labels?.[1] ?? "compare"} />}
        {valueFmt && <span className="ml-auto tabular-nums">max {valueFmt(max)}</span>}
      </div>
    </div>
  );
}

export function LegendDot({ color, label }: { color: string; label: string }) {
  return <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full" style={{ background: color }} /> {label}</span>;
}

export function StatTile({ label, value, sub, tone = "slate" }: {
  label: string; value: string; sub?: string; tone?: "slate" | "indigo" | "emerald" | "rose" | "amber";
}) {
  const tones: Record<string, string> = {
    slate: "text-slate-800", indigo: "text-indigo-700", emerald: "text-emerald-700", rose: "text-rose-700", amber: "text-amber-700",
  };
  return (
    <div className="rounded-lg bg-white p-4 ring-1 ring-slate-200">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{label}</div>
      <div className={`mt-1 text-xl font-bold tabular-nums ${tones[tone]}`}>{value}</div>
      {sub && <div className="mt-0.5 text-[11px] text-slate-400">{sub}</div>}
    </div>
  );
}

/** Series colours shared by the module dashboards (primary, comparison, accent). */
export const SERIES = {
  primary: "#4f46e5",  // indigo-600
  compare: "#38bdf8",  // sky-400
  positive: "#10b981", // emerald-500
  negative: "#f43f5e", // rose-500
  warn: "#f59e0b",     // amber-500
  muted: "#94a3b8",    // slate-400
} as const;

/** Round an axis maximum up to 1 / 2 / 2.5 / 5 × 10ⁿ so grid labels read cleanly. */
function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (v <= step * mag) return step * mag;
  }
  return 10 * mag;
}

export type TrendPoint = { label: string; values: number[] };
export type TrendSeries = { label: string; color: string };

/**
 * Grouped vertical bars over time (e.g. 12 months × [sales, collections]) with a y-axis,
 * dashed grid, per-bar hover tooltips, a legend and a screen-reader table of the values.
 */
export function TrendChart({ data, series, height = 180, valueFmt, empty = "No data for this period yet.", title }: {
  data: TrendPoint[];
  series: TrendSeries[];
  height?: number;
  valueFmt?: (v: number) => string;
  empty?: string;
  /** Accessible chart name, e.g. "Sales vs collections, last 12 months". */
  title?: string;
}) {
  const fmt = valueFmt ?? ((v: number) => Math.round(v).toLocaleString("en-IN"));
  const all = data.flatMap((d) => d.values);
  if (!data.length || all.every((v) => !v)) {
    return <div className="py-10 text-center text-xs text-slate-400">{empty}</div>;
  }
  const max = niceMax(Math.max(...all, 0));
  const W = 100 * data.length;
  const H = 100;
  const pad = series.length > 1 ? 14 : 24;
  const barW = (100 - pad * 2) / Math.max(series.length, 1);
  const ticks = [1, 0.75, 0.5, 0.25, 0];
  // The figure is positioned so it is the containing block of its absolutely positioned parts
  // (the screen-reader table below): with no positioned ancestor they are placed against the
  // page, outside every overflow-clipping card, and widen a phone screen sideways.
  return (
    <figure className="relative m-0">
      <div className="flex gap-2">
        <div className="relative w-12 shrink-0 text-right text-[10px] tabular-nums text-slate-400" style={{ height }} aria-hidden="true">
          {ticks.map((t) => (
            <span key={t} className="absolute right-0 -translate-y-1/2 whitespace-nowrap" style={{ top: `${(1 - t) * 100}%` }}>
              {fmt(max * t)}
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block w-full overflow-visible" style={{ height }}
            role="img" aria-label={title ?? series.map((s) => s.label).join(" vs ")}>
            {ticks.slice(0, -1).map((t) => (
              <line key={t} x1="0" x2={W} y1={H * (1 - t)} y2={H * (1 - t)} stroke="#e2e8f0" strokeWidth="1"
                strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
            ))}
            <line x1="0" x2={W} y1={H} y2={H} stroke="#cbd5e1" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            {data.map((d, i) =>
              d.values.map((v, s) => {
                const h = max > 0 ? (Math.max(v, 0) / max) * H : 0;
                const x = i * 100 + pad + s * barW;
                return (
                  <rect key={`${d.label}-${s}`} x={x + 1.5} y={H - h} width={Math.max(barW - 3, 1)} height={h}
                    fill={series[s]?.color ?? SERIES.primary}>
                    <title>{`${d.label} · ${series[s]?.label ?? ""}: ${fmt(v)}`}</title>
                  </rect>
                );
              }),
            )}
          </svg>
          <div className="mt-1 flex" aria-hidden="true">
            {data.map((d) => <span key={d.label} className="flex-1 truncate text-center text-[10px] text-slate-400">{d.label}</span>)}
          </div>
        </div>
      </div>
      <figcaption className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 pl-14 text-[11px] text-slate-500">
        {series.map((s) => <LegendDot key={s.label} color={s.color} label={s.label} />)}
      </figcaption>
      {/* sr-only sits on a block wrapper, not on the table: a table box grows to fit its cells,
          so a 1px "sr-only" table is as wide as its rows. The 1px wrapper clips it instead.
          The inline overflow is needed: on phones the unlayered rule div:has(> table) { overflow-x: auto }
          in globals.css beats the sr-only utility and would make this 1px box a focusable scroller. */}
      <div className="sr-only" style={{ overflow: "hidden" }}>
        <table>
          <caption>{title ?? "Trend"}</caption>
          <thead><tr><th scope="col">Period</th>{series.map((s) => <th key={s.label} scope="col">{s.label}</th>)}</tr></thead>
          <tbody>
            {data.map((d) => (
              <tr key={d.label}><th scope="row">{d.label}</th>{d.values.map((v, i) => <td key={i}>{fmt(v)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

export type StackSegment = { label: string; value: number; color: string; sub?: string };

/** One 100% horizontal bar split into segments, with a value legend (aging buckets, pass/fail, …). */
export function StackedBar({ segments, valueFmt, empty = "Nothing to show yet.", title }: {
  segments: StackSegment[];
  valueFmt?: (v: number) => string;
  empty?: string;
  title?: string;
}) {
  const fmt = valueFmt ?? ((v: number) => Math.round(v).toLocaleString("en-IN"));
  const total = segments.reduce((s, x) => s + Math.max(x.value, 0), 0);
  if (total <= 0) return <p className="px-2 py-6 text-center text-xs text-slate-400">{empty}</p>;
  return (
    <div>
      <div className="flex h-3 w-full overflow-hidden rounded-full bg-slate-100" role="img"
        aria-label={`${title ? `${title}: ` : ""}${segments.map((s) => `${s.label} ${fmt(s.value)}`).join(", ")}`}>
        {segments.filter((s) => s.value > 0).map((s) => (
          <span key={s.label} className="h-full" style={{ width: `${(s.value / total) * 100}%`, background: s.color }}
            title={`${s.label}: ${fmt(s.value)} (${Math.round((s.value / total) * 100)}%)`} />
        ))}
      </div>
      <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2">
        {segments.map((s) => (
          <li key={s.label} className="flex min-w-0 items-start gap-2">
            <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: s.color }} aria-hidden="true" />
            <span className="min-w-0">
              <span className="block truncate text-xs text-slate-500">{s.label}</span>
              <span className="block text-sm font-semibold tabular-nums text-slate-800">
                {fmt(s.value)} <span className="text-[11px] font-normal text-slate-400">{Math.round((Math.max(s.value, 0) / total) * 100)}%</span>
              </span>
              {s.sub && <span className="block truncate text-[11px] text-slate-400">{s.sub}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
