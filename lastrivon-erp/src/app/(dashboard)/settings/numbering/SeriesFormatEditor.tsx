"use client";

import { useMemo, useState } from "react";
import { DOC_NUMBER_MAX_LEN, formatSeriesNumber, PADDING_MAX, PADDING_MIN } from "@/lib/numberingMeta";

export type SeriesRow = {
  docType: string;
  label: string;
  group: string;
  manualSupported: boolean;
  configured: boolean;
  prefix: string;
  fyBased: boolean;
  padding: number;
  allowManual: boolean;
  lastUsed: number;
  nextSample: string;
};

type View = { periods: { fy: string; calendar: string }; series: SeriesRow[] };

const inputCls = "rounded-md px-2 py-1 text-xs ring-1 ring-slate-200 focus:outline-none focus:ring-indigo-400";
const btnCls = "rounded bg-white px-2 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-50";

export function SeriesFormatEditor({ initial, canEdit }: { initial: View; canEdit: boolean }) {
  const [view, setView] = useState(initial);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  async function send(method: "PUT" | "DELETE", row: Pick<SeriesRow, "docType">, body?: object): Promise<boolean> {
    const res = await fetch(`/api/number-series/${encodeURIComponent(row.docType)}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    if (!res || !res.ok) {
      setMsg({ text: `${row.docType}: ${data.error || "could not save"}`, error: true });
      return false;
    }
    setView(data as View);
    return true;
  }

  async function save(row: SeriesRow, next: Pick<SeriesRow, "prefix" | "fyBased" | "padding" | "allowManual">) {
    setBusy(true);
    setMsg(null);
    if (await send("PUT", row, next)) setMsg({ text: `${row.label} series saved` });
    setBusy(false);
  }

  async function reset(row: SeriesRow) {
    setBusy(true);
    setMsg(null);
    if (await send("DELETE", row)) setMsg({ text: `${row.label} is back to the default format` });
    setBusy(false);
  }

  async function allToFy() {
    if (!confirm("Switch every document type to the financial-year format (e.g. INV/26-27/00001)? Numbering restarts at 1 in each financial year. Existing documents keep their numbers.")) return;
    setBusy(true);
    setMsg(null);
    let failed = 0;
    for (const row of view.series) {
      if (row.fyBased) continue;
      const prefix = row.prefix.length > 4 ? row.docType.slice(0, 4) : row.prefix;
      const okd = await send("PUT", row, { prefix, fyBased: true, padding: Math.min(row.padding, 5), allowManual: row.allowManual });
      if (!okd) failed++;
    }
    setBusy(false);
    if (!failed) setMsg({ text: "All series now use the financial-year format" });
  }

  const groups = useMemo(() => {
    const m = new Map<string, SeriesRow[]>();
    for (const r of view.series) m.set(r.group, [...(m.get(r.group) ?? []), r]);
    return [...m.entries()];
  }, [view.series]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3 text-xs text-slate-600">
        <span>Current financial year <b>{view.periods.fy}</b> · calendar year <b>{view.periods.calendar}</b></span>
        {canEdit && (
          <button type="button" onClick={allToFy} disabled={busy} className={btnCls}>Use financial-year format for all</button>
        )}
      </div>
      {msg && (
        <div role="status" className={`mb-2 text-xs ${msg.error ? "text-rose-600" : "text-indigo-600"}`}>{msg.text}</div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Document</th>
              <th className="px-3 py-2 text-left">Prefix</th>
              <th className="px-3 py-2 text-left">Financial year</th>
              <th className="px-3 py-2 text-left">Digits</th>
              <th className="px-3 py-2 text-left">Typed numbers</th>
              <th className="px-3 py-2 text-left">Next number</th>
              {canEdit && <th className="relative px-3 py-2 text-left"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          {groups.map(([group, rows]) => (
            <tbody key={group} className="divide-y divide-slate-100">
              <tr><td colSpan={canEdit ? 7 : 6} className="bg-slate-50/60 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">{group}</td></tr>
              {rows.map((r) => (
                <SeriesLine key={`${r.docType}:${r.configured}:${r.prefix}:${r.fyBased}:${r.padding}:${r.allowManual}`} row={r} periods={view.periods} canEdit={canEdit} busy={busy} onSave={save} onReset={reset} />
              ))}
            </tbody>
          ))}
        </table>
      </div>
    </div>
  );
}

function SeriesLine({
  row, periods, canEdit, busy, onSave, onReset,
}: {
  row: SeriesRow;
  periods: View["periods"];
  canEdit: boolean;
  busy: boolean;
  onSave: (row: SeriesRow, next: Pick<SeriesRow, "prefix" | "fyBased" | "padding" | "allowManual">) => void;
  onReset: (row: SeriesRow) => void;
}) {
  const [prefix, setPrefix] = useState(row.prefix);
  const [fyBased, setFyBased] = useState(row.fyBased);
  const [padding, setPadding] = useState(row.padding);
  const [allowManual, setAllowManual] = useState(row.allowManual);
  const dirty = prefix !== row.prefix || fyBased !== row.fyBased || padding !== row.padding || allowManual !== row.allowManual;
  const cleanPrefix = prefix.trim().toUpperCase() || row.docType;
  const sample = dirty
    ? formatSeriesNumber({ prefix: cleanPrefix, fyBased, padding }, fyBased ? periods.fy : periods.calendar, fyBased === row.fyBased ? row.lastUsed + 1 : 1)
    : row.nextSample;
  const tooLong = sample.length > DOC_NUMBER_MAX_LEN;

  if (!canEdit) {
    return (
      <tr>
        <td className="px-3 py-2 text-sm font-medium text-slate-800">{row.label}</td>
        <td className="px-3 py-2 text-sm text-slate-700">{row.prefix}</td>
        <td className="px-3 py-2 text-sm text-slate-700">{row.fyBased ? "Yes" : "No"}</td>
        <td className="px-3 py-2 text-sm text-slate-700">{row.padding}</td>
        <td className="px-3 py-2 text-sm text-slate-700">{row.manualSupported ? (row.allowManual ? "Allowed" : "Off") : "—"}</td>
        <td className="px-3 py-2 font-mono text-sm text-indigo-700">{row.nextSample}</td>
      </tr>
    );
  }

  return (
    <tr>
      <td className="px-3 py-2 text-sm font-medium text-slate-800">
        {row.label}
        <div className="text-[10px] font-normal text-slate-400">{row.docType}{row.configured ? "" : " · default"}</div>
      </td>
      <td className="px-3 py-2">
        <input value={prefix} onChange={(e) => setPrefix(e.target.value.toUpperCase())} maxLength={10}
          aria-label={`${row.label} prefix`} className={`${inputCls} w-24 font-mono`} />
      </td>
      <td className="px-3 py-2">
        <input type="checkbox" checked={fyBased} onChange={(e) => setFyBased(e.target.checked)}
          aria-label={`${row.label}: number per financial year`} className="h-4 w-4 accent-indigo-600" />
      </td>
      <td className="px-3 py-2">
        <select value={padding} onChange={(e) => setPadding(Number(e.target.value))} aria-label={`${row.label} digits`} className={inputCls}>
          {Array.from({ length: PADDING_MAX - PADDING_MIN + 1 }, (_, i) => PADDING_MIN + i).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </td>
      <td className="px-3 py-2">
        {row.manualSupported ? (
          <input type="checkbox" checked={allowManual} onChange={(e) => setAllowManual(e.target.checked)}
            aria-label={`${row.label}: allow typed numbers`} className="h-4 w-4 accent-indigo-600" />
        ) : <span className="text-xs text-slate-300">—</span>}
      </td>
      <td className="px-3 py-2">
        <span className={`font-mono text-sm ${tooLong ? "text-rose-600" : "text-indigo-700"}`}>{sample}</span>
        {tooLong && <div className="text-[10px] text-rose-600">Over {DOC_NUMBER_MAX_LEN} characters</div>}
      </td>
      <td className="px-3 py-2">
        <div className="flex gap-1">
          <button type="button" disabled={busy || !dirty || tooLong} className={btnCls}
            onClick={() => onSave(row, { prefix: cleanPrefix, fyBased, padding, allowManual })}>Save</button>
          {row.configured && (
            <button type="button" disabled={busy} className={btnCls} onClick={() => onReset(row)}>Default</button>
          )}
        </div>
      </td>
    </tr>
  );
}
