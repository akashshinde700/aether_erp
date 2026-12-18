import type { ReactNode } from "react";
import { fmtMoney, fmtDate } from "../lib/format";

/** Presentational pieces shared by document detail pages (server-safe). */

export function DetailGrid({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-4">
      {items.map((it) => (
        <div key={it.label}>
          <dt className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{it.label}</dt>
          <dd className="mt-0.5 text-sm font-medium text-slate-800">{it.value ?? "-"}</dd>
        </div>
      ))}
    </dl>
  );
}

export function LineTable({
  columns, rows,
}: {
  columns: { label: string; w?: string }[];
  rows: { cells: ReactNode[]; key: string | number }[];
}) {
  return (
    <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
      <table className="w-full border-collapse">
        <thead>
          <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            {columns.map((c) => <th key={c.label} className="px-3 py-2 text-left">{c.label}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 bg-white">
          {rows.length === 0 && <tr><td colSpan={columns.length} className="px-3 py-6 text-center text-sm text-slate-400">No lines.</td></tr>}
          {rows.map((r) => (
            <tr key={r.key} className="hover:bg-slate-50/60">
              {r.cells.map((c, i) => <td key={i} className="px-3 py-2 text-sm text-slate-700">{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TotalsBox({ subtotal, cgst, sgst, igst, total, extra }: {
  subtotal: number; cgst?: number; sgst?: number; igst?: number; total: number; extra?: { label: string; value: string }[];
}) {
  return (
    <div className="ml-auto mt-4 w-full max-w-xs space-y-1 text-sm">
      <div className="flex justify-between text-slate-600"><span>Subtotal</span><span className="tabular-nums">{fmtMoney(subtotal)}</span></div>
      {extra?.map((e) => <div key={e.label} className="flex justify-between text-slate-600"><span>{e.label}</span><span className="tabular-nums">{e.value}</span></div>)}
      {cgst && cgst > 0 ? <div className="flex justify-between text-slate-600"><span>CGST</span><span className="tabular-nums">{fmtMoney(cgst)}</span></div> : null}
      {sgst && sgst > 0 ? <div className="flex justify-between text-slate-600"><span>SGST</span><span className="tabular-nums">{fmtMoney(sgst)}</span></div> : null}
      {igst && igst > 0 ? <div className="flex justify-between text-slate-600"><span>IGST</span><span className="tabular-nums">{fmtMoney(igst)}</span></div> : null}
      <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
        <span>Total</span><span className="tabular-nums">{fmtMoney(total)}</span>
      </div>
    </div>
  );
}

export function dateStr(d: Date | string | null | undefined) { return fmtDate(d); }
