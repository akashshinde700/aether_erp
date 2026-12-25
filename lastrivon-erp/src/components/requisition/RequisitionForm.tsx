"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Info, Plus, Trash2 } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea } from "../ui";
import { fmtMoney, fmtQty } from "@/lib/format";
import { SearchableSelect, type PickOption } from "../dc/SearchableSelect";
import { REQ_PRIORITIES } from "./meta";
import { blankReqLine } from "./lines";

export type ReqItemOpt = {
  id: number; code: string; name: string; uom: string | null; type: string;
  stock: number; minStock: number; reorderQty: number | null; rate: number; preferredVendorId: number | null;
};
export type ReqVendorOpt = { id: number; code: string; name: string; city: string | null };
export type ReqLineValues = { itemId: string; qty: string; estRate: string; vendorId: string; remarks: string };
export type ReqFormValues = {
  date: string; requiredBy: string; departmentId: string; priority: string; purpose: string; lines: ReqLineValues[];
};

export function RequisitionForm({
  mode, requisitionId, requisitionNumber, initial, items, vendors, departments, notices = [], rejectNote,
}: {
  mode: "create" | "edit";
  requisitionId?: number;
  requisitionNumber?: string;
  initial: ReqFormValues;
  items: ReqItemOpt[];
  vendors: ReqVendorOpt[];
  departments: { id: number; name: string }[];
  notices?: string[];
  /** Shown when a rejected requisition is being corrected for resubmission. */
  rejectNote?: string | null;
}) {
  const router = useRouter();
  const [v, setV] = useState<ReqFormValues>(initial);
  const [busy, setBusy] = useState<"" | "draft" | "submit">("");
  const [error, setError] = useState("");

  const itemMap = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);
  const vendorMap = useMemo(() => new Map(vendors.map((x) => [String(x.id), x])), [vendors]);
  const itemOptions: PickOption[] = useMemo(() => items.map((i) => ({
    value: String(i.id),
    label: `${i.code} · ${i.name}`,
    sub: [`Stock ${fmtQty(i.stock)}${i.uom ? ` ${i.uom}` : ""}`, i.minStock > 0 ? `min ${fmtQty(i.minStock)}` : null, i.stock < i.minStock ? "below minimum" : null]
      .filter(Boolean).join(" · "),
  })), [items]);
  const vendorOptions: PickOption[] = useMemo(() => vendors.map((x) => ({
    value: String(x.id), label: x.name, sub: [x.code, x.city].filter(Boolean).join(" · "),
  })), [vendors]);

  const set = (key: Exclude<keyof ReqFormValues, "lines">, value: string) => setV((s) => ({ ...s, [key]: value }));
  function setLine(i: number, key: keyof ReqLineValues, value: string) {
    setV((s) => ({ ...s, lines: s.lines.map((l, idx) => (idx === i ? { ...l, [key]: value } : l)) }));
  }
  function pickItem(i: number, itemId: string) {
    const it = itemMap.get(itemId);
    setV((s) => ({
      ...s,
      lines: s.lines.map((l, idx) => {
        if (idx !== i) return l;
        if (!it) return { ...l, itemId };
        const shortfall = Math.max(0, it.minStock - it.stock);
        const suggested = it.reorderQty && it.reorderQty > 0 ? Math.max(it.reorderQty, shortfall) : shortfall;
        return {
          ...l,
          itemId,
          qty: l.qty || (suggested > 0 ? String(Math.round(suggested * 1000) / 1000) : ""),
          estRate: it.rate > 0 ? String(it.rate) : l.estRate,
          vendorId: it.preferredVendorId && vendorMap.has(String(it.preferredVendorId)) ? String(it.preferredVendorId) : l.vendorId,
        };
      }),
    }));
  }
  const addLine = () => setV((s) => ({ ...s, lines: [...s.lines, blankReqLine()] }));
  const removeLine = (i: number) => setV((s) => ({ ...s, lines: s.lines.length > 1 ? s.lines.filter((_, idx) => idx !== i) : [blankReqLine()] }));

  const filled = v.lines.filter((l) => l.itemId || l.qty);
  const total = filled.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.estRate) || 0), 0);
  const dupItems = (() => {
    const seen = new Set<string>(); const dup = new Set<string>();
    for (const l of filled) { if (!l.itemId) continue; if (seen.has(l.itemId)) dup.add(l.itemId); seen.add(l.itemId); }
    return dup;
  })();
  const noVendor = filled.filter((l) => l.itemId && !l.vendorId).length;

  async function save(submit: boolean) {
    setError("");
    if (!filled.length) { setError("Add at least one item"); return; }
    const missing = filled.findIndex((l) => !l.itemId || !(Number(l.qty) > 0));
    if (missing >= 0) { setError(`Line ${missing + 1}: pick an item and enter a quantity`); return; }
    if (submit && !window.confirm("Submit this requisition for approval? A manager will be notified and it cannot be edited unless it is rejected.")) return;
    setBusy(submit ? "submit" : "draft");
    try {
      const res = await fetch(mode === "create" ? "/api/requisitions" : `/api/requisitions/${requisitionId}`, {
        method: mode === "create" ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...v, lines: filled, submit }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      router.push(`/requisitions/${data.id ?? requisitionId}`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy("");
    }
  }

  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(false); }}>
      <PageHeader
        title={mode === "create" ? "New Purchase Requisition" : `Edit ${requisitionNumber ?? "requisition"}`}
        subtitle="Ask purchasing for material — a manager approves it, then purchasing raises the purchase order(s)"
        actions={<>
          <Button variant="secondary" onClick={() => router.push(mode === "create" ? "/requisitions" : `/requisitions/${requisitionId}`)}>Cancel</Button>
          <Button type="submit" variant="secondary" disabled={Boolean(busy)}>{busy === "draft" ? "Saving…" : "Save draft"}</Button>
          <Button variant="primary" disabled={Boolean(busy)} onClick={() => void save(true)}>{busy === "submit" ? "Submitting…" : "Save & submit for approval"}</Button>
        </>}
      />
      {rejectNote && (
        <p className="mb-4 flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> Rejected: {rejectNote} — correct it and submit again.
        </p>
      )}
      {notices.map((n) => (
        <p key={n} className="mb-4 flex items-start gap-2 rounded-md bg-indigo-50 px-3 py-2 text-sm text-indigo-800 ring-1 ring-indigo-200">
          <Info className="mt-0.5 h-4 w-4 shrink-0" /> {n}
        </p>
      ))}
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}

      <div className="space-y-5">
        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-4 text-sm font-semibold text-slate-800">Requisition details</h2>
          <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Date *">
              <Input type="date" required value={v.date} onChange={(e) => set("date", e.target.value)} />
            </Field>
            <Field label="Required by" hint="When the material must be on site">
              <Input type="date" min={v.date} value={v.requiredBy} onChange={(e) => set("requiredBy", e.target.value)} />
            </Field>
            <Field label="Department">
              <Select value={v.departmentId} onChange={(e) => set("departmentId", e.target.value)}>
                <option value="">— None —</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </Select>
            </Field>
            <Field label="Priority">
              <Select value={v.priority} onChange={(e) => set("priority", e.target.value)}>
                {REQ_PRIORITIES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </Select>
            </Field>
            <Field label="Purpose / justification" className="sm:col-span-2 lg:col-span-4">
              <Textarea rows={2} maxLength={1000} value={v.purpose} onChange={(e) => set("purpose", e.target.value)}
                placeholder="e.g. Material for jobcard JC-26-00012, monthly consumables, breakdown spare" />
            </Field>
          </div>
        </section>

        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-800">Items</h2>
            <span className="text-xs text-slate-500">Estimated total <b className="tabular-nums text-slate-800">{fmtMoney(total)}</b></span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="w-8 px-2 py-2 text-left font-semibold">#</th>
                  <th className="px-2 py-2 text-left font-semibold">Item *</th>
                  <th className="w-28 px-2 py-2 text-right font-semibold">Qty *</th>
                  <th className="w-32 px-2 py-2 text-right font-semibold">Est. rate</th>
                  <th className="w-56 px-2 py-2 text-left font-semibold">Preferred vendor</th>
                  <th className="px-2 py-2 text-left font-semibold">Remarks</th>
                  <th className="w-28 px-2 py-2 text-right font-semibold">Amount</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {v.lines.map((l, i) => {
                  const it = itemMap.get(l.itemId);
                  const amount = (Number(l.qty) || 0) * (Number(l.estRate) || 0);
                  return (
                    <tr key={i} className="align-top">
                      <td className="px-2 py-2 text-xs text-slate-400">{i + 1}</td>
                      <td className="px-2 py-1.5">
                        <SearchableSelect options={itemOptions} value={l.itemId} onChange={(id) => pickItem(i, id)} ariaLabel={`Item for line ${i + 1}`}
                          placeholder="Search item by code or name…" inputClassName="!py-1.5" />
                        {it && (
                          <div className={`mt-1 text-[11px] ${it.stock < it.minStock ? "text-amber-700" : "text-slate-400"}`}>
                            In stock {fmtQty(it.stock)}{it.uom ? ` ${it.uom}` : ""}
                            {it.minStock > 0 ? ` · minimum ${fmtQty(it.minStock)}` : ""}
                            {it.stock < it.minStock ? " · below minimum" : ""}
                            {dupItems.has(l.itemId) ? <span className="text-rose-600"> · listed twice</span> : null}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1.5">
                        <Input type="number" step="any" min="0" value={l.qty} onChange={(e) => setLine(i, "qty", e.target.value)} className="!py-1.5 text-right" aria-label={`Quantity for line ${i + 1}`} />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input type="number" step="any" min="0" value={l.estRate} onChange={(e) => setLine(i, "estRate", e.target.value)} className="!py-1.5 text-right" aria-label={`Estimated rate for line ${i + 1}`} />
                      </td>
                      <td className="px-2 py-1.5">
                        <SearchableSelect options={vendorOptions} value={l.vendorId} onChange={(id) => setLine(i, "vendorId", id)} allowClear
                          ariaLabel={`Vendor for line ${i + 1}`} placeholder="Any vendor" inputClassName="!py-1.5" />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input value={l.remarks} maxLength={300} onChange={(e) => setLine(i, "remarks", e.target.value)} className="!py-1.5" aria-label={`Remarks for line ${i + 1}`} />
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums text-slate-700">{amount > 0 ? fmtMoney(amount) : "-"}</td>
                      <td className="px-1 py-1.5">
                        <button type="button" onClick={() => removeLine(i)} className="rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600" aria-label={`Remove line ${i + 1}`}>
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Button variant="secondary" size="sm" onClick={addLine}><Plus className="h-3.5 w-3.5" /> Add item</Button>
            {noVendor > 0 && (
              <span className="text-xs text-slate-500">{noVendor} line{noVendor === 1 ? "" : "s"} without a vendor — purchasing will pick one when raising the PO.</span>
            )}
          </div>
        </section>
      </div>
    </form>
  );
}
