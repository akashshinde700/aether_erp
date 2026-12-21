"use client";
import { todayISO } from "@/lib/format";

import { isValidElement, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Search, Download, Filter } from "lucide-react";
import { Badge, Input } from "./ui";
import { fmtMoney, fmtQty, fmtDate } from "../lib/format";
import { csvCell } from "../lib/csv";

/**
 * Serializable column contract (server components can pass this to the client):
 * cells render by `type`; derive any custom strings in the server page.
 */
export type Col = {
  key: string;
  label: string;
  type?: "text" | "strong" | "docnum" | "money" | "qty" | "num" | "pct" | "date" | "status" | "state" | "badge";
};

export type TableFilter = { key: string; label: string; options: { value: string; label: string }[] };

function cell(v: unknown, t?: Col["type"]) {
  switch (t) {
    case "strong": return <span className="font-medium text-slate-900">{String(v ?? "-")}</span>;
    case "docnum": return <span className="font-medium text-indigo-700">{String(v ?? "-")}</span>;
    case "money": return <span className="tabular-nums">{fmtMoney(v as number | string | null | undefined)}</span>;
    case "qty": return <span className="tabular-nums">{fmtQty(v as number | string | null | undefined)}</span>;
    case "num": return <span className="tabular-nums">{Number(v ?? 0).toLocaleString("en-IN")}</span>;
    case "pct": return <span className="tabular-nums">{Number(v ?? 0).toLocaleString("en-IN")}%</span>;
    case "date": return fmtDate(v as Date | string | null | undefined);
    case "state": return v != null ? String(v).padStart(2, "0") : "-";
    case "status": return <Badge status={String(v ?? "")} />;
    case "badge": return <Badge status="PLAIN" label={String(v ?? "-").replace(/_/g, " ")} />;
    default: return isValidElement(v) ? v : String(v ?? "-");
  }
}

const RIGHT: Col["type"][] = ["money", "qty", "num", "pct"];

export function DataTable<T extends Record<string, unknown>>({
  rows, columns, searchKeys, pageSize = 10, rowHrefPattern, idKey = "id", emptyText, exportName, filters, dateRangeKey,
}: {
  rows: T[]; columns: Col[]; searchKeys?: string[]; pageSize?: number;
  rowHrefPattern?: string; idKey?: string; emptyText?: string; exportName?: string;
  filters?: TableFilter[]; dateRangeKey?: string;
}) {
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const filtered = useMemo(() => {
    let out = rows;
    if (q.trim() && searchKeys?.length) {
      const needle = q.toLowerCase();
      out = out.filter((r) => searchKeys.some((k) => String(r[k] ?? "").toLowerCase().includes(needle)));
    }
    for (const f of filters ?? []) {
      const v = picked[f.key];
      if (v) out = out.filter((r) => String(r[f.key] ?? "") === v);
    }
    if (dateRangeKey && (dateFrom || dateTo)) {
      out = out.filter((row) => {
        const value = row[dateRangeKey];
        const day = value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? "").slice(0, 10);
        return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
      });
    }
    return out;
  }, [rows, q, searchKeys, filters, picked, dateRangeKey, dateFrom, dateTo]);

  const activeFilters = Object.values(picked).filter(Boolean).length + Number(Boolean(dateFrom || dateTo)) + Number(Boolean(q.trim()));

  function exportCsv() {
    const cols = columns.map((c) => c.label);
    const esc = (v: unknown) => {
      if (isValidElement(v)) return csvCell("");
      const normalized = typeof v === "string" ? v.replace(/[\r\n]+/g, " ") : v;
      return csvCell(normalized);
    };
    const lines = [cols.map(esc).join(",")];
    for (const r of filtered) lines.push(columns.map((c) => esc(r[c.key])).join(","));
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${exportName || "lastrivon-export"}-${todayISO()}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const cur = Math.min(page, pages);
  const slice = filtered.slice((cur - 1) * pageSize, cur * pageSize);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {searchKeys?.length ? (
          <div className="max-w-xs flex-1">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
              <Input value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Search…" className="pl-8" />
            </div>
          </div>
        ) : <div />}
        {(filters ?? []).map((f) => (
          <div key={f.key} className="flex items-center gap-1.5">
            <Filter className="h-3.5 w-3.5 text-slate-400" />
            <select value={picked[f.key] ?? ""} className="rounded-md border-0 bg-white px-2.5 py-1.5 text-xs text-slate-700 ring-1 ring-slate-200"
              onChange={(e) => { setPicked((s) => ({ ...s, [f.key]: e.target.value })); setPage(1); }}>
              <option value="">{f.label}: all</option>
              {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        ))}
        {dateRangeKey && (
          <div className="flex items-center gap-1.5 text-xs text-slate-500">
            <span>Date</span>
            <Input type="date" aria-label="From date" value={dateFrom} onChange={(e) => { setDateFrom(e.target.value); setPage(1); }} className="w-[135px] px-2 py-1.5 text-xs" />
            <span>to</span>
            <Input type="date" aria-label="To date" value={dateTo} onChange={(e) => { setDateTo(e.target.value); setPage(1); }} className="w-[135px] px-2 py-1.5 text-xs" />
          </div>
        )}
        {activeFilters > 0 && (
          <button onClick={() => { setPicked({}); setDateFrom(""); setDateTo(""); setQ(""); setPage(1); }} className="rounded-md bg-white px-2 py-1 text-[11px] font-medium text-indigo-600 ring-1 ring-indigo-100 hover:bg-indigo-50">
            Clear filters ({activeFilters})
          </button>
        )}
        {rows.length > 0 && (
          <button onClick={exportCsv} className="flex shrink-0 items-center gap-1.5 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">
            <Download className="h-3.5 w-3.5" /> Export CSV
          </button>
        )}
      </div>
      <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              {columns.map((c) => (
                <th key={c.key} className={`px-3 py-2 text-left font-semibold ${RIGHT.includes(c.type) ? "!text-right" : ""}`}>{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 bg-white">
            {slice.length === 0 && <tr><td colSpan={columns.length} className="px-3 py-8 text-center text-sm text-slate-400">{emptyText ?? "No records yet."}</td></tr>}
            {slice.map((row, i) => {
              const href = rowHrefPattern && row[idKey] != null ? `${rowHrefPattern}${String(row[idKey])}` : undefined;
              const rowKey = row[idKey] != null ? String(row[idKey]) : String(i);
              return (
                <tr key={rowKey} className={href ? "cursor-pointer hover:bg-indigo-50/40" : undefined}
                  onClick={() => href && (window.location.href = href)}>
                  {columns.map((c) => (
                    <td key={c.key} className={`px-3 py-2 text-sm text-slate-700 ${RIGHT.includes(c.type) ? "text-right" : ""}`}>
                      {cell(row[c.key], c.type)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {filtered.length > pageSize && (
        <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
          <span aria-live="polite">Showing {(cur - 1) * pageSize + 1}–{Math.min(cur * pageSize, filtered.length)} of {filtered.length} records · page {cur} of {pages} ({pageSize} per page)</span>
          <div className="flex gap-1">
            <button onClick={() => setPage(Math.max(1, cur - 1))} disabled={cur === 1}
              className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronLeft className="h-3.5 w-3.5" /></button>
            <button onClick={() => setPage(Math.min(pages, cur + 1))} disabled={cur === pages}
              className="rounded p-1 ring-1 ring-slate-200 disabled:opacity-40"><ChevronRight className="h-3.5 w-3.5" /></button>
          </div>
        </div>
      )}
    </div>
  );
}
