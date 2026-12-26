"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, cn, Field, Input, Textarea } from "./ui";
import { todayISO } from "@/lib/format";
import { hasQtyLeftToIssue, VWO_QTY_EPS } from "@/lib/vendorWorkOrderState";

export type VendorActionLine = {
  id: number;
  itemCode: string;
  description: string;
  qtyOrdered: number;
  qtySent: number;
  qtyReceived: number;
  qtyRejected: number;
  qtyDelivered: number;
  qtyUsed: number;
  warehouseId: number | null;
};
export type VendorWarehouse = { id: number; code: string; name: string };
/** A serial number in stock (released lot) that a serial-tracked line can send to the vendor. */
export type VendorSerialOption = { id: number; serialNo: string; warehouseId: number; lotNo: string | null };

export function VendorWorkOrderActions({ mode, workOrderId, status, lines, warehouses, serialsByLine }: {
  mode: "internal" | "vendor";
  workOrderId: number;
  status: string;
  lines: VendorActionLine[];
  warehouses: VendorWarehouse[];
  /** Internal issue only: serial-tracked lines name the units they send (the quantity is the count). */
  serialsByLine?: Record<number, VendorSerialOption[]>;
}) {
  const router = useRouter();
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [serialPicks, setSerialPicks] = useState<Record<number, number[]>>({});
  // Lines still to issue that an earlier partial issue fixed to one warehouse on offer: start the source there.
  const [warehouseId, setWarehouseId] = useState(() => {
    const fixedSources = [...new Set(lines.filter((line) => line.qtyOrdered - line.qtySent > VWO_QTY_EPS && line.warehouseId).map((line) => line.warehouseId))];
    return mode === "internal" && fixedSources.length === 1 && warehouses.some((warehouse) => warehouse.id === fixedSources[0]) ? String(fixedSources[0]) : "";
  });
  const [date, setDate] = useState(todayISO());
  const [vehicleNo, setVehicleNo] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const internal = mode === "internal";
  // A fully sent order (e.g. a REWORK order, born sent) has nothing to issue: no dead form that answers 422.
  const canIssue = internal && ["DRAFT", "ISSUED", "IN_PROGRESS"].includes(status) && hasQtyLeftToIssue(lines);
  const canDeliver = !internal && ["ISSUED", "IN_PROGRESS"].includes(status);
  const canSubmit = !internal && ["ISSUED", "IN_PROGRESS"].includes(status) && lines.some((line) => line.qtyDelivered > 0);
  // Once the last quantity is issued or delivered the form goes away, but its confirmation stays.
  if (!canIssue && !canDeliver && !canSubmit) return message ? <p role="status" className="rounded-lg bg-emerald-50 p-3 text-xs text-emerald-700 ring-1 ring-emerald-200">{message}</p> : null;
  // The empty choice issues from WH-MAIN (as the server does), so a line fixed elsewhere is locked under it too.
  const mainId = warehouses.find((warehouse) => warehouse.code === "WH-MAIN")?.id ?? null;
  const sourceId = warehouseId ? Number(warehouseId) : mainId;
  const serialLine = (lineId: number) => internal && serialsByLine?.[lineId] !== undefined;
  // Only the picks in the chosen source warehouse count (changing the source drops the others).
  const picksOf = (lineId: number) => {
    const here = new Set((serialsByLine?.[lineId] ?? []).filter((s) => s.warehouseId === sourceId).map((s) => s.id));
    return (serialPicks[lineId] ?? []).filter((id) => here.has(id));
  };

  async function submit() {
    setBusy(true); setError(""); setMessage("");
    try {
      const selected = lines.map((line) => serialLine(line.id)
        ? { workOrderLineId: line.id, qty: picksOf(line.id).length, serialIds: picksOf(line.id) }
        : { workOrderLineId: line.id, qty: Number(quantities[line.id] ?? 0) }).filter((line) => line.qty > 0);
      if (!selected.length) throw new Error("Enter a positive quantity on at least one line");
      const endpoint = internal ? `/api/vendor-work-orders/${workOrderId}/issue` : "/api/vendor-portal/deliveries";
      const res = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(!internal ? { workOrderId } : {}), date, warehouseId: warehouseId ? Number(warehouseId) : null,
          vehicleNo, notes, lines: selected,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Vendor transaction failed");
      setQuantities({}); setSerialPicks({}); setNotes("");
      setMessage(internal ? `Material issued on ${data.jobworkId ? `jobwork #${data.jobworkId}` : "challan"}; stock-out posted once.` : `Delivery submitted. GRN ${data.grnNumber ?? ""} is pending company QC; no stock is posted yet.`);
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  async function submitWork() {
    setBusy(true); setError(""); setMessage("");
    try {
      const res = await fetch(`/api/vendor-work-orders/${workOrderId}/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not submit work order");
      setMessage("Work order submitted to the company for GRN/QC completion."); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
      {(canIssue || canDeliver) && <>
        <div className="text-xs font-semibold text-slate-700">{internal ? "Issue material / work to supplier" : "Submit return delivery challan"}</div>
        <div className="grid gap-2 sm:grid-cols-3">
          {internal && <Field label="Source warehouse"><select value={warehouseId} onChange={(event) => setWarehouseId(event.target.value)} className="w-full rounded-md bg-white px-2 py-2 text-xs ring-1 ring-slate-300"><option value="">Default main warehouse</option>{warehouses.map((warehouse) => <option key={warehouse.id} value={warehouse.id}>{warehouse.code} · {warehouse.name}</option>)}</select></Field>}
          <Field label="Date"><Input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field>
          <Field label="Vehicle no."><Input value={vehicleNo} onChange={(event) => setVehicleNo(event.target.value)} /></Field>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {lines.map((line) => {
            const maximum = internal ? Math.max(0, line.qtyOrdered - line.qtySent) : Math.max(0, line.qtySent - line.qtyUsed - line.qtyDelivered);
            const fixedWarehouse = Boolean(internal && line.warehouseId && sourceId && sourceId !== line.warehouseId);
            if (serialLine(line.id)) {
              const options = (serialsByLine?.[line.id] ?? []).filter((serial) => serial.warehouseId === sourceId);
              const picked = picksOf(line.id);
              const whCode = warehouses.find((warehouse) => warehouse.id === sourceId)?.code ?? "the source warehouse";
              const full = picked.length >= maximum;
              return <fieldset key={line.id} className="relative sm:col-span-2" disabled={maximum <= 0 || fixedWarehouse}>
                <legend className="mb-1 text-xs font-medium text-slate-600">{line.itemCode} · {line.description}</legend>
                <p className="mb-1 text-[11px] text-slate-400">Serial-tracked: pick the units to send · {picked.length} of max {maximum} picked; sent {line.qtySent}/{line.qtyOrdered}{fixedWarehouse ? ` · line fixed to ${warehouses.find((warehouse) => warehouse.id === line.warehouseId)?.code ?? "another warehouse"}` : ""}</p>
                {options.length ? <div className="flex max-h-40 flex-wrap gap-1 overflow-y-auto">
                  {options.map((serial) => {
                    const on = picked.includes(serial.id);
                    return <label key={serial.id} title={serial.lotNo ? `Lot ${serial.lotNo}` : undefined} className={cn("relative inline-flex min-h-6 cursor-pointer items-center rounded px-2 py-0.5 font-mono text-[11px] ring-1 focus-within:ring-2 focus-within:ring-indigo-300",
                      on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-200 hover:bg-indigo-50", !on && full && "cursor-not-allowed opacity-50")}>
                      <input type="checkbox" className="sr-only" checked={on} disabled={!on && full} aria-label={`Send serial ${serial.serialNo}`}
                        onChange={() => setSerialPicks((current) => ({ ...current, [line.id]: on ? picked.filter((id) => id !== serial.id) : [...picked, serial.id] }))} />
                      {serial.serialNo}
                    </label>;
                  })}
                </div> : <p className="text-[11px] text-amber-700">No serial numbers of {line.itemCode} are in stock in released lots in {whCode}.</p>}
              </fieldset>;
            }
            return <Field key={line.id} label={`${line.itemCode} · ${line.description}`} hint={internal ? `Issue balance ${maximum}; sent ${line.qtySent}/${line.qtyOrdered}${fixedWarehouse ? ` · line fixed to ${warehouses.find((warehouse) => warehouse.id === line.warehouseId)?.code ?? "another warehouse"}` : ""}` : `Return balance ${maximum}; used ${line.qtyUsed}, accepted ${line.qtyReceived}, rejected ${line.qtyRejected}`}>
              <Input aria-label={`${internal ? "Issue" : "Delivery"} quantity for ${line.itemCode}`} type="number" min="0" max={maximum} step="any" value={quantities[line.id] ?? ""} onChange={(event) => setQuantities((current) => ({ ...current, [line.id]: event.target.value }))} placeholder={`Max ${maximum}`} disabled={maximum <= 0 || fixedWarehouse} />
            </Field>;
          })}
        </div>
        <Field label="Notes"><Textarea rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} placeholder={internal ? "Transport / issue notes" : "Delivery / transport notes"} /></Field>
        <Button size="sm" variant={internal ? "primary" : "success"} disabled={busy} onClick={submit}>{busy ? "Posting…" : internal ? "Issue selected quantities" : "Submit delivery for company GRN/QC"}</Button>
      </>}
      {canSubmit && <div className="border-t border-slate-200 pt-2"><Button size="sm" variant="secondary" disabled={busy} onClick={submitWork}>Submit work order after delivery</Button></div>}
      {error && <p className="text-xs text-rose-600">{error}</p>}
      {message && <p role="status" className="text-xs text-emerald-700">{message}</p>}
    </div>
  );
}
