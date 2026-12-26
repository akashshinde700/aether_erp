"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { cn } from "@/components/ui";

type Row = { id: number; code: string; name: string; isActive: boolean; items: number; bomLines: number };

const inputCls = "w-full rounded-md border-0 bg-white px-2 py-1.5 text-sm ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500";

async function send(url: string, method: string, body?: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => ({}));
    return typeof data.error === "string" && data.error ? data.error : `Request failed (HTTP ${res.status})`;
  } catch {
    return "Could not reach the server — check your connection and try again";
  }
}

function UomRow({ row, canEdit, onDone }: { row: Row; canEdit: boolean; onDone: (msg: string, error?: boolean) => void }) {
  const [code, setCode] = useState(row.code);
  const [name, setName] = useState(row.name);
  const [busy, setBusy] = useState(false);
  const used = row.items + row.bomLines;
  const dirty = code.trim().toUpperCase() !== row.code || name.trim() !== row.name;

  async function run(method: string, body?: unknown, done?: string) {
    setBusy(true);
    const err = await send(`/api/uoms/${row.id}`, method, body);
    setBusy(false);
    onDone(err ?? done ?? "Saved", Boolean(err));
  }

  return (
    <tr className={cn(!row.isActive && "bg-slate-50/60 text-slate-500")}>
      <td className="px-3 py-2">
        {canEdit ? <input aria-label={`Code of ${row.code}`} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} className={cn(inputCls, "w-28 font-mono uppercase")} />
          : <span className="font-mono text-sm font-medium">{row.code}</span>}
      </td>
      <td className="px-3 py-2">
        {canEdit ? <input aria-label={`Name of ${row.code}`} value={name} onChange={(e) => setName(e.target.value)} className={inputCls} /> : <span className="text-sm">{row.name}</span>}
      </td>
      <td className="px-3 py-2 text-sm tabular-nums">{row.items}</td>
      <td className="px-3 py-2 text-sm tabular-nums">{row.bomLines}</td>
      <td className="px-3 py-2">
        <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-medium ring-1", row.isActive ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : "bg-slate-100 text-slate-600 ring-slate-200")}>
          {row.isActive ? "Active" : "Inactive"}
        </span>
      </td>
      {canEdit && (
        <td className="whitespace-nowrap px-3 py-2 text-right">
          <div className="flex items-center justify-end gap-1.5">
            {busy && <Loader2 className="h-4 w-4 animate-spin text-slate-400" aria-hidden="true" />}
            <button type="button" disabled={!dirty || busy} onClick={() => void run("PUT", { code, name }, `${code.trim().toUpperCase()} saved`)}
              className="rounded bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-40">Save</button>
            <button type="button" disabled={busy} onClick={() => void run("PUT", { isActive: !row.isActive }, `${row.code} ${row.isActive ? "deactivated" : "reactivated"}`)}
              className="rounded bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50 disabled:opacity-40">
              {row.isActive ? "Deactivate" : "Activate"}
            </button>
            <button type="button" disabled={busy || used > 0} title={used > 0 ? "In use — deactivate it instead" : `Delete ${row.code}`}
              aria-label={`Delete ${row.code}`}
              onClick={() => { if (window.confirm(`Delete unit ${row.code}?`)) void run("DELETE", undefined, `${row.code} deleted`); }}
              className="rounded p-1 text-slate-400 hover:text-rose-600 disabled:opacity-30"><Trash2 className="h-4 w-4" aria-hidden="true" /></button>
          </div>
        </td>
      )}
    </tr>
  );
}

export function UomEditor({ rows, canEdit }: { rows: Row[]; canEdit: boolean }) {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);

  function done(text: string, error = false) {
    setMsg({ text, error });
    if (!error) router.refresh();
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim() || !name.trim()) { setMsg({ text: "Enter the code and the name of the unit", error: true }); return; }
    setBusy(true);
    const err = await send("/api/uoms", "POST", { code, name });
    setBusy(false);
    if (!err) { setCode(""); setName(""); }
    done(err ?? `${code.trim().toUpperCase()} added`, Boolean(err));
  }

  return (
    <div>
      {msg && <div role={msg.error ? "alert" : "status"} className={cn("mb-3 rounded-md px-3 py-2 text-sm ring-1", msg.error ? "bg-rose-50 text-rose-700 ring-rose-200" : "bg-emerald-50 text-emerald-800 ring-emerald-200")}>{msg.text}</div>}
      {canEdit && (
        <form onSubmit={(e) => void add(e)} className="mb-4 flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor="uom-code" className="mb-1 block text-xs font-medium text-slate-600">Code</label>
            <input id="uom-code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="NOS" maxLength={15} className={cn(inputCls, "w-28 font-mono uppercase")} />
          </div>
          <div className="min-w-[200px] flex-1">
            <label htmlFor="uom-name" className="mb-1 block text-xs font-medium text-slate-600">Name</label>
            <input id="uom-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Numbers" maxLength={60} className={inputCls} />
          </div>
          <button type="submit" disabled={busy} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />}Add unit
          </button>
        </form>
      )}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Code</th>
              <th className="px-3 py-2 text-left">Name</th>
              <th className="px-3 py-2 text-left">Items</th>
              <th className="px-3 py-2 text-left">BOM lines</th>
              <th className="px-3 py-2 text-left">Status</th>
              {canEdit && <th className="relative px-3 py-2"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.length === 0 && <tr><td colSpan={canEdit ? 6 : 5} className="px-3 py-6 text-center text-sm text-slate-400">No units yet — add PCS, KG, MTR …</td></tr>}
            {rows.map((r) => <UomRow key={`${r.id}-${r.code}-${r.name}-${r.isActive}`} row={r} canEdit={canEdit} onDone={done} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}
