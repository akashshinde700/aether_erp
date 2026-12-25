"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PackageCheck, X } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "../ui";
import { fmtQty } from "@/lib/format";
import { RETURN_CONDITIONS } from "./meta";

export type ReturnLineOpt = { id: number; description: string; code: string | null; uom: string | null; outstanding: number };

/** "Record return" for a returnable challan: quantity back per line, condition, receiving store. */
export function ReturnDialog({
  challanId, challanNumber, lines, warehouses, defaultWarehouseId, minDate, today,
}: {
  challanId: number;
  challanNumber: string;
  lines: ReturnLineOpt[];
  warehouses: { id: number; code: string; name: string }[];
  defaultWarehouseId: number | null;
  minDate: string;
  today: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(today);
  const [warehouseId, setWarehouseId] = useState(defaultWarehouseId ? String(defaultWarehouseId) : "");
  const [notes, setNotes] = useState("");
  const [rows, setRows] = useState(() => lines.map((l) => ({ lineId: l.id, qty: "", condition: "OK", remarks: "" })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const setRow = (i: number, key: "qty" | "condition" | "remarks", value: string) =>
    setRows((rs) => rs.map((r, idx) => (idx === i ? { ...r, [key]: value } : r)));

  const totalBack = rows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const over = rows.some((r, i) => (Number(r.qty) || 0) > lines[i].outstanding + 0.0005);

  async function save() {
    setError("");
    if (!(totalBack > 0)) { setError("Enter the quantity returned on at least one line"); return; }
    if (over) { setError("A line returns more than is still out"); return; }
    setBusy(true);
    try {
      const res = await fetch(`/api/delivery-challans/${challanId}/return`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ date, warehouseId, notes, lines: rows.filter((r) => Number(r.qty) > 0) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record the return");
      setOpen(false);
      setRows(lines.map((l) => ({ lineId: l.id, qty: "", condition: "OK", remarks: "" })));
      setNotes("");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not record the return");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="success" onClick={() => setOpen(true)}><PackageCheck className="h-3.5 w-3.5" /> Record return</Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/40 p-4 sm:p-10" role="dialog" aria-modal="true" aria-labelledby="dc-return-title">
          <div className="w-full max-w-3xl rounded-xl bg-white shadow-xl ring-1 ring-slate-200">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
              <h2 id="dc-return-title" className="text-sm font-semibold text-slate-800">Record goods returned against {challanNumber}</h2>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="rounded p-1 text-slate-400 hover:bg-slate-100"><X className="h-4 w-4" /></button>
            </div>
            <div className="space-y-4 p-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Return date">
                  <Input type="date" value={date} min={minDate} max={today} onChange={(e) => setDate(e.target.value)} />
                </Field>
                <Field label="Receive into" hint="Stock comes back IN to this store">
                  <Select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                    {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}
                  </Select>
                </Field>
              </div>
              <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
                <table className="w-full border-collapse text-sm">
                  <thead>
                    <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                      <th className="px-2 py-2 text-left font-semibold">Goods</th>
                      <th className="px-2 py-2 text-right font-semibold">Still out</th>
                      <th className="px-2 py-2 text-right font-semibold">Returned now</th>
                      <th className="px-2 py-2 text-left font-semibold">Condition</th>
                      <th className="px-2 py-2 text-left font-semibold">Remarks</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {lines.map((l, i) => {
                      const q = Number(rows[i].qty) || 0;
                      return (
                        <tr key={l.id} className={l.outstanding <= 0 ? "opacity-50" : undefined}>
                          <td className="px-2 py-1.5">
                            <div className="font-medium text-slate-800">{l.description}</div>
                            {l.code && <div className="text-[11px] text-slate-400">{l.code}</div>}
                          </td>
                          <td className="px-2 py-1.5 text-right tabular-nums">{fmtQty(l.outstanding)} {l.uom ?? ""}</td>
                          <td className="px-2 py-1.5 text-right">
                            <Input type="number" step="any" min="0" max={l.outstanding} disabled={l.outstanding <= 0} value={rows[i].qty}
                              onChange={(e) => setRow(i, "qty", e.target.value)}
                              className={`!py-1 !w-24 text-right ${q > l.outstanding + 0.0005 ? "!ring-rose-400" : ""}`} aria-label={`Returned quantity for ${l.description}`} />
                          </td>
                          <td className="px-2 py-1.5">
                            <Select value={rows[i].condition} disabled={l.outstanding <= 0} onChange={(e) => setRow(i, "condition", e.target.value)} className="!py-1">
                              {RETURN_CONDITIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                            </Select>
                          </td>
                          <td className="px-2 py-1.5">
                            <Input value={rows[i].remarks} maxLength={300} disabled={l.outstanding <= 0} onChange={(e) => setRow(i, "remarks", e.target.value)} className="!py-1" />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <Field label="Notes (optional)">
                <Textarea value={notes} maxLength={1000} rows={2} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. party's return challan no., vehicle" />
              </Field>
              {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-5 py-3">
              <Button variant="ghost" size="sm" onClick={() => setRows(lines.map((l) => ({ lineId: l.id, qty: l.outstanding > 0 ? String(l.outstanding) : "", condition: "OK", remarks: "" })))}>
                Fill everything still out
              </Button>
              <div className="flex gap-2">
                <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
                <Button variant="success" disabled={busy || !(totalBack > 0) || over} onClick={() => void save()}>{busy ? "Saving…" : "Save return"}</Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
