"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, Select, Textarea } from "./ui";
import { todayISO } from "@/lib/format";

export type ProductionMaterialInput = {
  id: number;
  item: { code: string; name: string };
  qtyPlanned: number | string;
  qtyConsumed: number | string;
  bomPath: string | null;
  warehouseId: number | null;
};
export type WarehouseInput = { id: number; code: string; name: string };

/** Completion is a single transaction: actual leaf consumption, good-only output and variance reasons. */
export function ProductionCompletionForm({ batchId, number, qtyPlanned, materials, warehouses, finishedWarehouseId }: {
  batchId: number; number: string; qtyPlanned: number | string; materials: ProductionMaterialInput[]; warehouses: WarehouseInput[]; finishedWarehouseId: number | null;
}) {
  const router = useRouter();
  const [good, setGood] = useState(String(qtyPlanned));
  const [rejected, setRejected] = useState("0");
  const [outputReason, setOutputReason] = useState("");
  const [finished, setFinished] = useState(finishedWarehouseId ? String(finishedWarehouseId) : "");
  const [consumed, setConsumed] = useState<Record<number, string>>({});
  const [materialWarehouse, setMaterialWarehouse] = useState<Record<number, string>>({});
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function complete() {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/production/${batchId}/complete`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          qtyProduced: good, qtyRejected: rejected, outputReason,
          consumed: Object.fromEntries(materials.map((material) => [material.id, consumed[material.id] ?? ""])),
          warehouses: { ...Object.fromEntries(materials.map((material) => [material.id, materialWarehouse[material.id] ?? ""])), finished },
          consumptionReasons: Object.fromEntries(materials.map((material) => [material.id, reasons[material.id] ?? ""])),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Production completion failed");
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  return (
    <details className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" open>
      <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-slate-800">Complete {number} — enter actual quantities</summary>
      <div className="space-y-4 border-t border-slate-100 p-4">
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">Planned quantity stock se automatically nahi kategi. Har leaf material ka actual consumed quantity aur variance reason check karein. Sirf Good quantity available finished stock mein jaayegi; Rejected quantity stock mein post nahi hogi.</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Good produced qty" hint={`Planned ${qtyPlanned}`}><Input type="number" min="0.001" step="any" value={good} onChange={(event) => setGood(event.target.value)} required /></Field>
          <Field label="Rejected qty (no stock-in)"><Input type="number" min="0" step="any" value={rejected} onChange={(event) => setRejected(event.target.value)} /></Field>
          <Field label="Finished goods warehouse"><Select value={finished} onChange={(event) => setFinished(event.target.value)}><option value="">Default FG warehouse</option>{warehouses.map((warehouse) => <option key={warehouse.id} value={warehouse.id}>{warehouse.code} · {warehouse.name}</option>)}</Select></Field>
          <Field label="Output variance reason" hint="Required when good + rejected exceeds planned"><Input value={outputReason} onChange={(event) => setOutputReason(event.target.value)} /></Field>
        </div>
        <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full min-w-[850px] text-left text-xs">
            <thead className="bg-slate-50 text-slate-500"><tr><th className="px-3 py-2">Leaf material / BOM path</th><th className="px-3 py-2">Planned</th><th className="px-3 py-2">Actual consumed *</th><th className="px-3 py-2">Source warehouse</th><th className="px-3 py-2">Variance reason *</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {materials.map((material) => {
                const actual = consumed[material.id] ?? "";
                const differs = actual !== "" && Math.abs(Number(actual) - Number(material.qtyPlanned)) > 0.0005;
                return <tr key={material.id}>
                  <td className="px-3 py-2"><div className="font-medium text-slate-800">{material.item.code} · {material.item.name}</div>{material.bomPath && <div className="mt-1 max-w-xs text-[10px] text-slate-400">{material.bomPath}</div>}</td>
                  <td className="px-3 py-2 tabular-nums">{Number(material.qtyPlanned)}</td>
                  <td className="px-3 py-2"><Input aria-label={`Actual consumed for ${material.item.code}`} type="number" min="0" step="any" value={actual} onChange={(event) => setConsumed((current) => ({ ...current, [material.id]: event.target.value }))} placeholder={String(material.qtyPlanned)} required /></td>
                  <td className="px-3 py-2"><Select aria-label={`Warehouse for ${material.item.code}`} value={materialWarehouse[material.id] ?? (material.warehouseId ? String(material.warehouseId) : "")} onChange={(event) => setMaterialWarehouse((current) => ({ ...current, [material.id]: event.target.value }))}><option value="">Default RM warehouse</option>{warehouses.map((warehouse) => <option key={warehouse.id} value={warehouse.id}>{warehouse.code}</option>)}</Select></td>
                  <td className="px-3 py-2"><Input aria-label={`Consumption variance reason for ${material.item.code}`} value={reasons[material.id] ?? ""} onChange={(event) => setReasons((current) => ({ ...current, [material.id]: event.target.value }))} placeholder={differs ? "Required for variance" : "Optional when equal to plan"} required={differs} /></td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
        {!materials.length && <p className="text-sm text-rose-600">This batch has no material lines. Add a valid BOM/material plan before completion.</p>}
        <div className="flex flex-wrap items-center gap-3"><Button variant="success" disabled={busy || !materials.length} onClick={complete}>{busy ? "Posting transaction…" : "Complete and post stock"}</Button>{error && <span className="text-xs text-rose-600">{error}</span>}</div>
      </div>
    </details>
  );
}

export function ProductionReworkForm({ batchId, remaining, defaultWarehouseId }: { batchId: number; remaining: number; defaultWarehouseId: number | null }) {
  const router = useRouter();
  const [qty, setQty] = useState(String(remaining));
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(todayISO());
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function createRework() {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/production/${batchId}/rework`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ qtyPlanned: qty, reason, date, notes, finishedWarehouseId: defaultWarehouseId }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create rework");
      router.push(`/production/${data.id}`); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }
  return <details className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><summary className="cursor-pointer text-sm font-semibold text-indigo-700">Create linked rework batch ({remaining} rejected qty not yet planned)</summary><div className="mt-3 grid gap-3 sm:grid-cols-2"><Field label="Rework qty"><Input type="number" min="0.001" max={remaining} step="any" value={qty} onChange={(event) => setQty(event.target.value)} /></Field><Field label="Date"><Input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field><Field label="Rework reason *" className="sm:col-span-2"><Textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Defect and exact correction to perform" /></Field><Field label="Notes" className="sm:col-span-2"><Input value={notes} onChange={(event) => setNotes(event.target.value)} /></Field></div><div className="mt-3 flex items-center gap-3"><Button size="sm" disabled={busy || remaining <= 0 || !reason.trim()} onClick={createRework}>Create rework</Button>{error && <span className="text-xs text-rose-600">{error}</span>}</div></details>;
}
