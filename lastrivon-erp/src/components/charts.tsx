/** Dependency-free SVG charts for the analytics dashboards (server-safe). */

export function BarChart({ data, height = 160, color = "#4f46e5", alt = "#a5b4fc", valueFmt }: {
  data: { label: string; value: number; value2?: number }[];
  height?: number; color?: string; alt?: string;
  valueFmt?: (v: number) => string;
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
              <rect x={x + slot * 0.14} y={height / 4 - 2 - h1} width={w} height={h1} fill={color} rx="0.4" />
              {d.value2 != null && (
                <rect x={x + slot * 0.14 + w + slot * 0.08} y={height / 4 - 2 - h2} width={w} height={h2} fill={alt} rx="0.4" />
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
        <LegendDot color={color} label="this metric" />
        {data.some((d) => d.value2 != null) && <LegendDot color={alt} label="compare" />}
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
