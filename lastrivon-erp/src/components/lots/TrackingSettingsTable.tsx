"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Save, Search } from "lucide-react";
import { Badge, Button, Input, Select, cn } from "@/components/ui";
import { fmtQty } from "@/lib/format";
import { useLotApi } from "./useLotApi";

export type TrackingItem = {
  id: number; code: string; name: string; type: string; isActive: boolean; uom: string; category: string | null;
  lotTracked: boolean; serialTracked: boolean; shelfLifeDays: number | null; qcRequired: boolean;
  lots: number; lotQty: number; serialsInStock: number;
};

type Draft = { lotTracked: boolean; serialTracked: boolean; shelf: string };

function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-40",
        checked ? "bg-indigo-600" : "bg-slate-300",
      )}>
      <span className={cn("inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform", checked ? "translate-x-4" : "translate-x-0.5")} />
    </button>
  );
}

const PAGE = 60;

function Row({ item, canWrite }: { item: TrackingItem; canWrite: boolean }) {
  const initial: Draft = { lotTracked: item.lotTracked, serialTracked: item.serialTracked, shelf: item.shelfLifeDays ? String(item.shelfLifeDays) : "" };
  const [draft, setDraft] = useState<Draft>(initial);
  const [saved, setSaved] = useState(false);
  const { busy, error, setError, send } = useLotApi();
  const service = item.type === "SERVICE";
  const dirty = draft.lotTracked !== initial.lotTracked || draft.serialTracked !== initial.serialTracked || draft.shelf.trim() !== initial.shelf;
  const shelfN = draft.shelf.trim() === "" ? null : Number(draft.shelf);
  const shelfProblem = shelfN !== null && (!Number.isInteger(shelfN) || shelfN < 1 || shelfN > 36500) ? "Whole days, 1 to 36500" : null;

  function change(patch: Partial<Draft>) {
    setSaved(false);
    setError("");
    setDraft((d) => ({ ...d, ...patch }));
  }

  async function save() {
    if (shelfProblem) return;
    const done = await send(`/api/lots/settings/${item.id}`, { lotTracked: draft.lotTracked, serialTracked: draft.serialTracked, shelfLifeDays: draft.shelf.trim() }, "PUT");
    if (done) setSaved(true);
  }

  return (
    <tr className={cn("align-top", !item.isActive && "opacity-60")}>
      <td className="px-3 py-2">
        <div className="font-medium text-slate-800">{item.code}</div>
        <div className="text-xs text-slate-500">{item.name}</div>
        <div className="mt-0.5 text-[10px] text-slate-400">{item.type.replace(/_/g, " ").toLowerCase()}{item.category ? ` · ${item.category}` : ""}{item.isActive ? "" : " · inactive"}</div>
      </td>
      <td className="px-3 py-2"><Switch checked={draft.lotTracked} onChange={(v) => change({ lotTracked: v })} label={`Lot tracking for ${item.code}`} disabled={!canWrite || service || busy} /></td>
      <td className="px-3 py-2"><Switch checked={draft.serialTracked} onChange={(v) => change({ serialTracked: v })} label={`Serial tracking for ${item.code}`} disabled={!canWrite || service || busy} /></td>
      <td className="px-3 py-2">
        <Input type="number" min="1" max="36500" step="1" inputMode="numeric" aria-label={`Shelf life in days for ${item.code}`} value={draft.shelf}
          disabled={!canWrite || service || busy} placeholder="—" onChange={(e) => change({ shelf: e.target.value })}
          onKeyDown={(e) => { if (e.key === "Enter" && dirty) { e.preventDefault(); void save(); } }} className="w-24" />
        {shelfProblem && <div className="mt-1 text-[11px] text-rose-700">{shelfProblem}</div>}
      </td>
      <td className="px-3 py-2">{item.qcRequired ? <Badge status="QUARANTINE" label="QC release" /> : <span className="text-xs text-slate-400">—</span>}</td>
      <td className="px-3 py-2 text-xs text-slate-600">
        {item.lots > 0
          ? <Link href={`/lots?item=${item.id}`} className="text-indigo-700 hover:underline">{item.lots} lot{item.lots === 1 ? "" : "s"} · {fmtQty(item.lotQty)} {item.uom}</Link>
          : <span className="text-slate-400">No lots</span>}
        {item.serialsInStock > 0 && <div>{item.serialsInStock} serial{item.serialsInStock === 1 ? "" : "s"} in stock</div>}
      </td>
      <td className="px-3 py-2 text-right">
        {canWrite && !service && (dirty || saved || error) && (
          <div className="flex flex-col items-end gap-1">
            {dirty && <Button size="sm" onClick={save} disabled={busy || !!shelfProblem}><Save className="h-3.5 w-3.5" aria-hidden /> {busy ? "Saving…" : "Save"}</Button>}
            {saved && !dirty && <span className="text-[11px] text-emerald-700" aria-live="polite">Saved</span>}
            {error && <span className="max-w-[16rem] text-left text-[11px] text-rose-700" role="alert">{error}</span>}
          </div>
        )}
      </td>
    </tr>
  );
}

/** Item list with lot / serial tracking switches and shelf life, saved per row. */
export function TrackingSettingsTable({ items, canWrite }: { items: TrackingItem[]; canWrite: boolean }) {
  const [q, setQ] = useState("");
  const [show, setShow] = useState("all");
  const [type, setType] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const types = useMemo(() => [...new Set(items.map((i) => i.type))].sort(), [items]);
  const rows = useMemo(() => {
    const term = q.trim().toLowerCase();
    return items.filter((i) => {
      if (type && i.type !== type) return false;
      if (show === "tracked" && !(i.lotTracked || i.serialTracked)) return false;
      if (show === "untracked" && (i.lotTracked || i.serialTracked)) return false;
      if (show === "serial" && !i.serialTracked) return false;
      if (show === "shelf" && !i.shelfLifeDays) return false;
      if (show === "qc" && !i.qcRequired) return false;
      if (!term) return true;
      return `${i.code} ${i.name} ${i.category ?? ""}`.toLowerCase().includes(term);
    });
  }, [items, q, show, type]);
  const tracked = items.filter((i) => i.lotTracked || i.serialTracked).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="relative block min-w-[14rem] flex-1">
          <span className="sr-only">Search items</span>
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
          <Input value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }} placeholder="Search item code, name or category" className="pl-8" />
        </label>
        <label className="relative block w-44">
          <span className="sr-only">Show</span>
          <Select value={show} onChange={(e) => { setShow(e.target.value); setLimit(PAGE); }}>
            <option value="all">All items</option>
            <option value="tracked">Tracked ({tracked})</option>
            <option value="untracked">Not tracked</option>
            <option value="serial">Serial-tracked</option>
            <option value="shelf">With shelf life</option>
            <option value="qc">Needs QC release</option>
          </Select>
        </label>
        <label className="relative block w-44">
          <span className="sr-only">Item type</span>
          <Select value={type} onChange={(e) => { setType(e.target.value); setLimit(PAGE); }}>
            <option value="">All types</option>
            {types.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ").toLowerCase()}</option>)}
          </Select>
        </label>
        <span className="ml-auto text-xs text-slate-500">{rows.length} of {items.length} items · {tracked} tracked</span>
      </div>
      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full min-w-[820px] border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2">Item</th>
              <th className="px-3 py-2">Lot / batch</th>
              <th className="px-3 py-2">Serial no</th>
              <th className="px-3 py-2">Shelf life (days)</th>
              <th className="px-3 py-2">Quality</th>
              <th className="px-3 py-2">Lots</th>
              <th className="relative px-3 py-2"><span className="sr-only">Save</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.slice(0, limit).map((i) => <Row key={i.id} item={i} canWrite={canWrite} />)}
            {!rows.length && (
              <tr><td colSpan={7} className="px-3 py-10 text-center text-sm text-slate-400">No items match. Clear the search or filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {rows.length > limit && (
        <div className="text-center">
          <Button variant="secondary" size="sm" onClick={() => setLimit((n) => n + PAGE)}>Show {Math.min(PAGE, rows.length - limit)} more</Button>
        </div>
      )}
    </div>
  );
}
