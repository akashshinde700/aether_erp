"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { fmtDuration, fmtPct } from "@/lib/oee";

export type TrendPointView = {
  key: string;
  label: string;
  oee: number | null;
  availability: number | null;
  performance: number | null;
  quality: number | null;
  logs: number;
  downtimeMinutes: number;
};

export type TrendMetric = "oee" | "availability" | "performance" | "quality";

const METRIC_LABEL: Record<TrendMetric, string> = { oee: "OEE", availability: "Availability", performance: "Performance", quality: "Quality" };
const INK = "#4f46e5"; // series colour (app indigo)
const GRID = "#e2e8f0";
const AXIS_TEXT = "#64748b";

/**
 * Single-series line chart of a 0–100 % factor over days or weeks: hairline grid, 2 px line with
 * gaps where nothing was logged, ≥ 8 px markers, an optional dashed target line and a crosshair
 * tooltip (mouse, touch and arrow keys). The hero chart also offers the numbers as a table.
 */
export function OeeTrendChart({
  points, metric = "oee", title, height = 220, target, compact = false, showTable = false,
}: {
  points: TrendPointView[];
  metric?: TrendMetric;
  title?: string;
  height?: number;
  /** Dashed reference line, e.g. 0.85 for world-class OEE. */
  target?: number;
  compact?: boolean;
  showTable?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Start narrow (phone-safe) and take the real width from the box before the first paint, so the
  // SVG never pushes a grid track wider than the viewport.
  const [width, setWidth] = useState(320);
  const [hover, setHover] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (el.clientWidth > 0) setWidth(Math.max(200, Math.round(el.clientWidth)));
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(200, Math.round(entry.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const values = points.map((p) => p[metric]);
  const measured = values.filter((v): v is number => v !== null);
  const m = compact ? { l: 34, r: 8, t: 8, b: 20 } : { l: 40, r: 16, t: 14, b: 26 };
  const pw = Math.max(10, width - m.l - m.r);
  const ph = Math.max(10, height - m.t - m.b);
  const n = points.length;
  const xAt = (i: number) => m.l + (n <= 1 ? pw / 2 : (i * pw) / (n - 1));
  const yAt = (v: number) => m.t + ph - Math.max(0, Math.min(1, v)) * ph;

  // Line segments: break the line where a day has no measurement.
  const segments: string[] = [];
  let cur = "";
  values.forEach((v, i) => {
    if (v === null) {
      if (cur) segments.push(cur);
      cur = "";
      return;
    }
    cur += `${cur ? "L" : "M"}${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`;
  });
  if (cur) segments.push(cur);

  const ticks = compact ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];
  const maxLabels = Math.max(2, Math.floor(pw / (compact ? 64 : 58)));
  const step = Math.max(1, Math.ceil(n / maxLabels));
  const showMarkers = n <= (compact ? 31 : 45);

  function pick(clientX: number) {
    const el = box.current;
    if (!el || n === 0) return;
    const x = clientX - el.getBoundingClientRect().left;
    const i = n <= 1 ? 0 : Math.round(((x - m.l) / pw) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  }

  function onKey(e: React.KeyboardEvent) {
    if (n === 0) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const base = hover ?? (e.key === "ArrowRight" ? -1 : n);
      setHover(Math.max(0, Math.min(n - 1, base + (e.key === "ArrowRight" ? 1 : -1))));
    } else if (e.key === "Escape") setHover(null);
  }

  const hp = hover !== null ? points[hover] : null;
  const hv = hover !== null ? values[hover] : null;
  const summary = measured.length
    ? `${METRIC_LABEL[metric]} by ${n > 0 && points[0].label.startsWith("Wk") ? "week" : "day"}: ${measured.length} of ${n} periods measured, lowest ${fmtPct(Math.min(...measured))}, highest ${fmtPct(Math.max(...measured))}.`
    : `${METRIC_LABEL[metric]}: nothing measured in this period.`;

  return (
    <figure className="m-0">
      {title && <figcaption className="mb-1 text-xs font-medium text-slate-600">{title}</figcaption>}
      <div ref={box} className="relative select-none overflow-hidden" style={{ height }}
        onMouseMove={(e) => pick(e.clientX)} onMouseLeave={() => setHover(null)}
        onTouchStart={(e) => pick(e.touches[0].clientX)} onTouchMove={(e) => pick(e.touches[0].clientX)}>
        <svg width={width} height={height} role="img" aria-label={summary} tabIndex={0} onKeyDown={onKey} onBlur={() => setHover(null)}
          className="block overflow-visible outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={m.l} x2={m.l + pw} y1={yAt(t)} y2={yAt(t)} stroke={GRID} strokeWidth={1} />
              <text x={m.l - 6} y={yAt(t)} dy="0.32em" textAnchor="end" fontSize={10} fill={AXIS_TEXT}>{Math.round(t * 100)}%</text>
            </g>
          ))}
          {target !== undefined && (
            <g>
              <line x1={m.l} x2={m.l + pw} y1={yAt(target)} y2={yAt(target)} stroke={AXIS_TEXT} strokeWidth={1} strokeDasharray="4 4" />
              <text x={m.l + pw} y={yAt(target) - 4} textAnchor="end" fontSize={10} fill={AXIS_TEXT}>
                World class {Math.round(target * 100)}%
              </text>
            </g>
          )}
          {points.map((p, i) => (i % step === 0 || i === n - 1) && (n - 1 - i >= step / 2 || i === n - 1) ? (
            <text key={p.key} x={xAt(i)} y={height - 6} textAnchor="middle" fontSize={10} fill={AXIS_TEXT}>{p.label}</text>
          ) : null)}
          {segments.map((d, i) => <path key={i} d={d} fill="none" stroke={INK} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />)}
          {values.map((v, i) => {
            if (v === null) return null;
            const isolated = (i === 0 || values[i - 1] === null) && (i === n - 1 || values[i + 1] === null);
            if (!showMarkers && !isolated && hover !== i) return null;
            return <circle key={points[i].key} cx={xAt(i)} cy={yAt(v)} r={hover === i ? 5 : 4} fill={INK} stroke="#fff" strokeWidth={2} />;
          })}
          {hover !== null && <line x1={xAt(hover)} x2={xAt(hover)} y1={m.t} y2={m.t + ph} stroke="#94a3b8" strokeWidth={1} pointerEvents="none" />}
        </svg>
        {hp && (
          <div role="status" className="pointer-events-none absolute top-0 z-10 w-44 rounded-lg bg-white p-2 text-xs shadow-lg ring-1 ring-slate-200"
            style={{ left: Math.min(Math.max(0, xAt(hover!) + 10), Math.max(0, width - 180)) }}>
            <div className="font-semibold text-slate-800">{hp.label}</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums text-slate-900">{METRIC_LABEL[metric]} {fmtPct(hv)}</div>
            {!compact && (
              <dl className="mt-1 grid grid-cols-2 gap-x-2 text-slate-600">
                <dt>Availability</dt><dd className="text-right tabular-nums">{fmtPct(hp.availability)}</dd>
                <dt>Performance</dt><dd className="text-right tabular-nums">{fmtPct(hp.performance)}</dd>
                <dt>Quality</dt><dd className="text-right tabular-nums">{fmtPct(hp.quality)}</dd>
                <dt>Logs</dt><dd className="text-right tabular-nums">{hp.logs}</dd>
                <dt>Downtime</dt><dd className="text-right tabular-nums">{fmtDuration(hp.downtimeMinutes)}</dd>
              </dl>
            )}
            {hp.logs === 0 && <div className="mt-1 text-slate-400">No production logged</div>}
          </div>
        )}
        {measured.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-400">Nothing measured in this period</div>
        )}
      </div>
      {showTable && n > 0 && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-slate-500 hover:text-slate-700">Show the numbers as a table</summary>
          <div className="mt-2 max-h-72 overflow-auto rounded-md ring-1 ring-slate-200">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-2 py-1.5 text-left">Period</th>
                  <th className="px-2 py-1.5 text-right">OEE</th>
                  <th className="px-2 py-1.5 text-right">Availability</th>
                  <th className="px-2 py-1.5 text-right">Performance</th>
                  <th className="px-2 py-1.5 text-right">Quality</th>
                  <th className="px-2 py-1.5 text-right">Logs</th>
                  <th className="px-2 py-1.5 text-right">Downtime</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums text-slate-700">
                {points.map((p) => (
                  <tr key={p.key}>
                    <td className="px-2 py-1">{p.label}</td>
                    <td className="px-2 py-1 text-right font-medium">{fmtPct(p.oee)}</td>
                    <td className="px-2 py-1 text-right">{fmtPct(p.availability)}</td>
                    <td className="px-2 py-1 text-right">{fmtPct(p.performance)}</td>
                    <td className="px-2 py-1 text-right">{fmtPct(p.quality)}</td>
                    <td className="px-2 py-1 text-right">{p.logs}</td>
                    <td className="px-2 py-1 text-right">{p.downtimeMinutes ? fmtDuration(p.downtimeMinutes) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </figure>
  );
}

