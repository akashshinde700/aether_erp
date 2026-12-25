"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { Button, Card, Field, Input, th, td } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { fmtDate, fmtQty } from "@/lib/format";

type Row = { id: number; itemId: number; itemCode: string; itemName: string; uom: string | null; forecastDate: string; qty: number; notes: string | null };
type ItemOption = { id: number; code: string; name: string; type: string; uom: string | null };
type Draft = { id: number | null; itemId: string; forecastDate: string; qty: string; notes: string };

/** Forecast lines per item and date; MRP runs with "Saved forecasts" on use the lines inside their horizon. */
export function ForecastManager({ rows, items, canWrite, today, maxDate }: { rows: Row[]; items: ItemOption[]; canWrite: boolean; today: string; maxDate: string }) {
  const router = useRouter();
  const empty: Draft = { id: null, itemId: "", forecastDate: today, qty: "", notes: "" };
  const [draft, setDraft] = useState<Draft>(empty);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [upcoming, setUpcoming] = useState(true);

  const options: SearchSelectOption[] = useMemo(() => items.map((i) => ({ value: i.id, label: `${i.code} — ${i.name}`, sub: i.uom ?? undefined })), [items]);
  const q = query.trim().toLowerCase();
  const shown = rows.filter((r) => (!upcoming || r.forecastDate >= today) && (!q || `${r.itemCode} ${r.itemName} ${r.notes ?? ""}`.toLowerCase().includes(q)));
  const total = shown.reduce((s, r) => s + r.qty, 0);

  const qtyN = Number(draft.qty);
  const errs = {
    item: !draft.itemId ? "Pick an item" : null,
    date: !draft.forecastDate ? "Enter a date" : draft.forecastDate < today || draft.forecastDate > maxDate ? `Between ${today} and ${maxDate}` : null,
    qty: !(qtyN > 0) ? "Quantity must be more than zero" : null,
  };
  const invalid = Boolean(errs.item || errs.date || errs.qty) || draft.notes.length > 300;

  async function save() {
    setSubmitted(true);
    setError(null);
    if (invalid) return;
    setBusy(true);
    try {
      const res = await fetch(draft.id ? `/api/mrp-forecasts/${draft.id}` : "/api/mrp-forecasts", {
        method: draft.id ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: Number(draft.itemId), forecastDate: draft.forecastDate, qty: qtyN, notes: draft.notes.trim() || null }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(json.error ?? "The forecast could not be saved");
        return;
      }
      setDraft(empty);
      setSubmitted(false);
      router.refresh();
    } catch {
      setError("Network error — nothing was saved");
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: Row) {
    if (!window.confirm(`Delete the forecast of ${fmtQty(row.qty)} ${row.itemCode} on ${fmtDate(row.forecastDate)}?`)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/mrp-forecasts/${row.id}`, { method: "DELETE" });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(json.error ?? "The forecast could not be deleted");
      else router.refresh();
    } catch {
      setError("Network error — nothing was deleted");
    } finally {
      setBusy(false);
    }
  }

  const show = (msg: string | null) => (submitted && msg ? <p className="mt-1 text-xs text-rose-600">{msg}</p> : null);

  return (
    <div className="space-y-4">
      {canWrite && (
        <Card title={draft.id ? "Edit forecast" : "Add forecast"}>
          <form
            className="grid gap-3 p-4 sm:grid-cols-12 sm:items-start"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            noValidate
          >
            <div className="sm:col-span-5">
              <Field label="Item">
                <SearchSelect value={draft.itemId} onChange={(v) => setDraft((d) => ({ ...d, itemId: v }))} options={options} placeholder="Item…" label="Item" />
              </Field>
              {show(errs.item)}
            </div>
            <div className="sm:col-span-2">
              <Field label="Date">
                <Input type="date" min={today} max={maxDate} value={draft.forecastDate} onChange={(e) => setDraft((d) => ({ ...d, forecastDate: e.target.value }))} />
              </Field>
              {show(errs.date)}
            </div>
            <div className="sm:col-span-2">
              <Field label="Quantity">
                <Input type="number" min={0} step="any" inputMode="decimal" value={draft.qty} onChange={(e) => setDraft((d) => ({ ...d, qty: e.target.value }))} />
              </Field>
              {show(errs.qty)}
            </div>
            <div className="sm:col-span-3">
              <Field label="Note">
                <Input maxLength={300} placeholder="e.g. dealer scheme" value={draft.notes} onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))} />
              </Field>
            </div>
            <div className="flex flex-wrap gap-2 sm:col-span-12 sm:justify-end">
              {draft.id && <Button variant="ghost" onClick={() => { setDraft(empty); setSubmitted(false); }} disabled={busy}>Cancel edit</Button>}
              <Button type="submit" disabled={busy}><Plus className="h-4 w-4" aria-hidden /> {draft.id ? "Save forecast" : "Add forecast"}</Button>
            </div>
            {error && <p role="alert" className="text-sm text-rose-600 sm:col-span-12">{error}</p>}
          </form>
        </Card>
      )}

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="min-w-[12rem] flex-1">
            <Input type="search" placeholder="Search item or note…" aria-label="Search forecasts" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" className="h-4 w-4 accent-indigo-600" checked={upcoming} onChange={() => setUpcoming((v) => !v)} /> Upcoming only
          </label>
          <span className="text-sm text-slate-500">{shown.length} line(s) · {fmtQty(total)} total</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse">
            <thead>
              <tr>
                <th className={th}>Date</th>
                <th className={th}>Item</th>
                <th className={`${th} text-right`}>Qty</th>
                <th className={th}>Note</th>
                {canWrite && <th className={`${th} text-right`}>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr><td colSpan={canWrite ? 5 : 4} className="px-3 py-8 text-center text-sm text-slate-400">
                  {rows.length === 0 ? "No forecasts yet. Add expected demand per item and date, then run MRP with “Saved forecasts”." : "No forecasts match."}
                </td></tr>
              )}
              {shown.map((r) => (
                <tr key={r.id} className="border-t border-slate-100">
                  <td className={`${td} whitespace-nowrap`}>{fmtDate(r.forecastDate)}</td>
                  <td className={td}><span className="font-medium text-slate-900">{r.itemCode}</span> <span className="text-xs text-slate-500">{r.itemName}</span></td>
                  <td className={`${td} text-right tabular-nums`}>{fmtQty(r.qty)}{r.uom ? ` ${r.uom}` : ""}</td>
                  <td className={`${td} text-xs text-slate-500`}>{r.notes ?? ""}</td>
                  {canWrite && (
                    <td className={`${td} whitespace-nowrap text-right`}>
                      <Button size="sm" variant="ghost" title="Edit" className="relative" disabled={busy || r.forecastDate < today}
                        onClick={() => { setDraft({ id: r.id, itemId: String(r.itemId), forecastDate: r.forecastDate, qty: String(r.qty), notes: r.notes ?? "" }); setSubmitted(false); window.scrollTo({ top: 0, behavior: "smooth" }); }}>
                        <Pencil className="h-4 w-4" aria-hidden /><span className="sr-only">Edit {r.itemCode}</span>
                      </Button>
                      <Button size="sm" variant="ghost" title="Delete" className="relative" disabled={busy} onClick={() => void remove(r)}>
                        <Trash2 className="h-4 w-4 text-rose-600" aria-hidden /><span className="sr-only">Delete {r.itemCode}</span>
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
