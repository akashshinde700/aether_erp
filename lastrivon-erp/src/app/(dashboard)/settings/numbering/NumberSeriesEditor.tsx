"use client";

import { useState } from "react";

type Row = { key: string; current: number; sample: string };

export function NumberSeriesEditor({ rows, canEdit }: { rows: Row[]; canEdit: boolean }) {
  const [items, setItems] = useState(rows);
  const [msg, setMsg] = useState("");

  async function save(row: Row, next: number) {
    setMsg("");
    const res = await fetch(`/api/numbering/${encodeURIComponent(row.key)}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      // The API stores the last number drawn; the next document draws current + 1.
      body: JSON.stringify({ current: next - 1 }),
    }).catch(() => null);
    if (!res || !res.ok) {
      const data = res ? await res.json().catch(() => ({})) : {};
      setMsg(data.error || "Could not update the series");
      return;
    }
    setItems((xs) => xs.map((x) => (x.key === row.key
      ? { ...x, current: next - 1, sample: x.sample.replace(/\d+$/, (m) => String(next).padStart(m.length, "0")) }
      : x)));
    setMsg(`${row.key} next number set to ${next}`);
  }

  return (
    <div>
      {msg && <div className="mb-2 text-xs text-indigo-600">{msg}</div>}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Series</th>
              <th className="px-3 py-2 text-left">Last used</th>
              <th className="px-3 py-2 text-left">Next number looks like</th>
              {canEdit && <th className="px-3 py-2 text-left">Set next</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {items.length === 0 && (
              <tr><td colSpan={canEdit ? 4 : 3} className="px-3 py-6 text-center text-sm text-slate-400">No sequences yet — they appear as documents are created.</td></tr>
            )}
            {items.map((r) => (
              <tr key={r.key}>
                <td className="px-3 py-2 text-sm font-medium text-slate-800">{r.key}</td>
                <td className="px-3 py-2 text-sm tabular-nums text-slate-700">{r.current}</td>
                <td className="px-3 py-2 font-mono text-sm text-indigo-700">{r.sample}</td>
                {canEdit && (
                  <td className="px-3 py-2">
                    <SetNext onSet={(next) => save(r, next)} min={r.current + 1} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SetNext({ min, onSet }: { min: number; onSet: (n: number) => void }) {
  const [v, setV] = useState("");
  return (
    <div className="flex items-center gap-2">
      <input value={v} onChange={(e) => setV(e.target.value)} type="number" min={min}
        placeholder={String(min)} aria-label="Set next number" className="w-24 rounded-md px-2 py-1 text-xs ring-1 ring-slate-200 focus:outline-none focus:ring-indigo-400" />
      <button onClick={() => { const n = Number(v); if (Number.isSafeInteger(n) && n >= min) onSet(n); }}
        className="rounded bg-white px-2 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50">Save</button>
    </div>
  );
}
