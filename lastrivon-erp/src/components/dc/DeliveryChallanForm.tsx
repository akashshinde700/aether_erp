"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Info, MapPin, Plus, Trash2 } from "lucide-react";
import { Button, Field, Input, PageHeader, Select, Textarea } from "../ui";
import { fmtMoney, fmtQty } from "@/lib/format";
import { SearchableSelect, type PickOption } from "./SearchableSelect";
import {
  DC_PURPOSES, DC_TYPES, DEFAULT_NON_RETURNABLE_TERMS, DEFAULT_RETURNABLE_TERMS, EWAY_BILL_THRESHOLD, TRANSPORT_MODES,
  defaultTypeForPurpose, purposeTypeError,
} from "./meta";
import { blankDcLine } from "./lines";

export type DcPartyOpt = {
  id: number; code: string; name: string; type: string; gstin: string | null; city: string | null;
  transporterName: string | null; ship: { name: string; address: string; stateCode: number | null };
};
export type DcItemOpt = {
  id: number; code: string; name: string; hsnCode: string | null; uom: string | null; gstRate: number; rate: number;
};
export type DcWarehouseOpt = { id: number; code: string; name: string };
export type DcRefOpt = { id: number; label: string; partyId: number | null };

export type DcLineValues = {
  itemId: string; description: string; hsnCode: string; uom: string; qty: string; rate: string; gstRate: string; remarks: string;
};
export type DcFormValues = {
  partyId: string; date: string; purpose: string; challanType: string; expectedReturnDate: string; warehouseId: string;
  shipToName: string; shipToAddress: string; shipToStateCode: string; referenceNo: string; referenceDate: string;
  transportMode: string; transporterName: string; vehicleNo: string; lrNo: string; ewayBillNo: string; driverName: string; driverPhone: string;
  salesOrderId: string; jobcardId: string; invoiceId: string; notes: string; terms: string;
  lines: DcLineValues[];
};

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const DEFAULT_TERMS = [DEFAULT_RETURNABLE_TERMS, DEFAULT_NON_RETURNABLE_TERMS, ""];

export function DeliveryChallanForm({
  mode, challanId, challanNumber, initial, parties, items, warehouses, salesOrders, jobcards, invoices, stock, states, notices = [],
}: {
  mode: "create" | "edit";
  challanId?: number;
  challanNumber?: string;
  initial: DcFormValues;
  parties: DcPartyOpt[];
  items: DcItemOpt[];
  warehouses: DcWarehouseOpt[];
  salesOrders: DcRefOpt[];
  jobcards: DcRefOpt[];
  invoices: DcRefOpt[];
  /** On-hand quantity by `${itemId}:${warehouseId}`. */
  stock: Record<string, number>;
  states: { value: number; label: string }[];
  /** Prefill messages shown under the header (e.g. "Prefilled from sales order …"). */
  notices?: string[];
}) {
  const router = useRouter();
  const [v, setV] = useState<DcFormValues>(initial);
  const [busy, setBusy] = useState<"" | "draft" | "issue">("");
  const [error, setError] = useState("");

  const partyMap = useMemo(() => new Map(parties.map((p) => [String(p.id), p])), [parties]);
  const itemMap = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);
  const party = partyMap.get(v.partyId);
  const warehouse = warehouses.find((w) => String(w.id) === v.warehouseId);
  const purposeSpec = DC_PURPOSES.find((p) => p.value === v.purpose);
  const typeLocked = Boolean(purposeSpec?.forced);
  const returnable = v.challanType === "RETURNABLE";

  const partyOptions: PickOption[] = useMemo(() => parties.map((p) => ({
    value: String(p.id),
    label: p.name,
    sub: [p.code, p.type === "BOTH" ? "Customer & supplier" : p.type === "SUPPLIER" ? "Supplier" : "Customer", p.gstin, p.city].filter(Boolean).join(" · "),
  })), [parties]);
  const itemOptions: PickOption[] = useMemo(() => items.map((i) => {
    const onHand = v.warehouseId ? stock[`${i.id}:${v.warehouseId}`] ?? 0 : null;
    return {
      value: String(i.id),
      label: `${i.code} · ${i.name}`,
      sub: [i.hsnCode ? `HSN ${i.hsnCode}` : null, onHand !== null ? `${fmtQty(onHand)} ${i.uom ?? ""} in stock`.trim() : null].filter(Boolean).join(" · "),
    };
  }), [items, stock, v.warehouseId]);

  const set = <K extends keyof DcFormValues>(key: K, value: DcFormValues[K]) => setV((s) => ({ ...s, [key]: value }));

  function choosePartyFor(next: DcFormValues, partyId: string): DcFormValues {
    const p = partyMap.get(partyId);
    const out = { ...next, partyId };
    if (p) {
      out.shipToName = p.ship.name;
      out.shipToAddress = p.ship.address;
      out.shipToStateCode = p.ship.stateCode ? String(p.ship.stateCode) : "";
      if (!out.transporterName && p.transporterName) out.transporterName = p.transporterName;
    }
    // References must belong to the chosen party.
    if (out.salesOrderId && salesOrders.find((s) => String(s.id) === out.salesOrderId)?.partyId !== Number(partyId)) out.salesOrderId = "";
    if (out.invoiceId && invoices.find((s) => String(s.id) === out.invoiceId)?.partyId !== Number(partyId)) out.invoiceId = "";
    return out;
  }

  function applyType(next: DcFormValues, challanType: string): DcFormValues {
    const out = { ...next, challanType };
    if (challanType === "RETURNABLE") {
      if (!out.expectedReturnDate) out.expectedReturnDate = addDays(out.date || new Date().toISOString().slice(0, 10), 30);
    }
    // Same reference rules as the server: an invoice reference only on returnable goods that are not
    // "on approval" (those are billed from the challan); a supply never references a sales order.
    if (challanType !== "RETURNABLE" || out.purpose === "APPROVAL") out.invoiceId = "";
    if (challanType === "NON_RETURNABLE" && out.purpose === "SUPPLY") out.salesOrderId = "";
    if (DEFAULT_TERMS.includes(out.terms.trim())) {
      out.terms = challanType === "RETURNABLE" ? DEFAULT_RETURNABLE_TERMS : DEFAULT_NON_RETURNABLE_TERMS;
    }
    return out;
  }

  function setPurpose(purpose: string) {
    setV((s) => applyType({ ...s, purpose }, defaultTypeForPurpose(purpose)));
  }

  function setLine(i: number, key: keyof DcLineValues, value: string) {
    setV((s) => ({
      ...s,
      lines: s.lines.map((l, idx) => {
        if (idx !== i) return l;
        const next = { ...l, [key]: value };
        if (key === "itemId") {
          const prev = itemMap.get(l.itemId);
          const it = itemMap.get(value);
          if (it) {
            if (!l.description || l.description === prev?.name) next.description = it.name;
            next.hsnCode = it.hsnCode ?? "";
            next.uom = it.uom ?? "";
            next.gstRate = String(it.gstRate ?? 0);
            if (!l.rate || Number(l.rate) === (prev?.rate ?? -1)) next.rate = it.rate ? String(it.rate) : "";
          }
        }
        return next;
      }),
    }));
  }

  const totals = useMemo(() => {
    let qty = 0;
    let value = 0;
    for (const l of v.lines) {
      const q = Number(l.qty) || 0;
      qty += q;
      value += q * (Number(l.rate) || 0);
    }
    return { qty: Math.round(qty * 1000) / 1000, value: Math.round(value * 100) / 100 };
  }, [v.lines]);

  const stockIssues = v.lines.map((l) => {
    if (!l.itemId || !v.warehouseId) return null;
    const onHand = stock[`${l.itemId}:${v.warehouseId}`] ?? 0;
    const q = Number(l.qty) || 0;
    return { onHand, short: q > onHand + 0.0005 };
  });
  const anyShort = stockIssues.some((s) => s?.short);
  const ewayMissing = totals.value > EWAY_BILL_THRESHOLD && !v.ewayBillNo.trim();
  const typeError = purposeTypeError(v.challanType, v.purpose);

  async function submit(issueNow: boolean) {
    setError("");
    if (!v.partyId) { setError("Select the party the goods are going to"); return; }
    if (typeError) { setError(typeError); return; }
    if (issueNow) {
      const where = warehouse ? `${warehouse.code} · ${warehouse.name}` : "the main store";
      const msg = `Issue this challan now?\n\nStock goes OUT from ${where}${returnable ? " and is tracked until it comes back" : ""}.`;
      if (!window.confirm(msg)) return;
    }
    setBusy(issueNow ? "issue" : "draft");
    try {
      const payload = { ...v, lines: v.lines.filter((l) => l.itemId || l.description.trim() || l.qty), issueNow };
      const res = await fetch(mode === "create" ? "/api/delivery-challans" : `/api/delivery-challans/${challanId}`, {
        method: mode === "create" ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      const id = data.id ?? challanId;
      router.push(`/delivery-challans/${id}`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy("");
    }
  }

  const soForParty = salesOrders.filter((s) => !v.partyId || s.partyId === Number(v.partyId));
  const invForParty = invoices.filter((s) => !v.partyId || s.partyId === Number(v.partyId));

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(false); }}>
      <PageHeader
        title={mode === "create" ? "New Delivery Challan" : `Edit ${challanNumber ?? "delivery challan"}`}
        subtitle="GST Rule 55 challan for goods that leave without a sale invoice — job work, repair, approval, samples, exhibitions, branch transfers"
        actions={<>
          <Button variant="secondary" onClick={() => router.push(mode === "create" ? "/delivery-challans" : `/delivery-challans/${challanId}`)}>Cancel</Button>
          <Button type="submit" variant="secondary" disabled={Boolean(busy)}>{busy === "draft" ? "Saving…" : mode === "create" ? "Save draft" : "Save changes"}</Button>
          <Button variant="primary" disabled={Boolean(busy)} onClick={() => void submit(true)}>{busy === "issue" ? "Issuing…" : "Save & issue"}</Button>
        </>}
      />
      {notices.map((n) => (
        <p key={n} className="mb-4 flex items-start gap-2 rounded-md bg-indigo-50 px-3 py-2 text-sm text-indigo-800 ring-1 ring-indigo-200">
          <Info className="mt-0.5 h-4 w-4 shrink-0" /> {n}
        </p>
      ))}
      {error && <p className="mb-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200" role="alert">{error}</p>}

      <div className="space-y-5">
        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-4 text-sm font-semibold text-slate-800">Challan details</h2>
          <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Party (consignee) *" className="sm:col-span-2"
              hint={party ? [party.gstin ? `GSTIN ${party.gstin}` : "Unregistered", party.code].join(" · ") : "Customer, supplier or job worker — type to search"}>
              <SearchableSelect options={partyOptions} value={v.partyId} required ariaLabel="Party"
                onChange={(id) => setV((s) => choosePartyFor(s, id))} placeholder="Search party by name, code, GSTIN, city…" />
            </Field>
            <Field label="Challan date *">
              <Input type="date" required value={v.date} onChange={(e) => set("date", e.target.value)} />
            </Field>
            <Field label="Send from warehouse *" hint="Stock goes out of (and returns to) this store">
              <Select value={v.warehouseId} required onChange={(e) => set("warehouseId", e.target.value)}>
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}
              </Select>
            </Field>
            <Field label="Purpose *" hint={purposeSpec?.hint}>
              <Select value={v.purpose} onChange={(e) => setPurpose(e.target.value)}>
                {DC_PURPOSES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </Select>
            </Field>
            <Field label="Challan type *" hint={typeLocked ? `Fixed for ${purposeSpec?.label.toLowerCase()}` : returnable ? "Goods come back — tracked until returned" : "Goods do not come back"}>
              <Select value={v.challanType} disabled={typeLocked} onChange={(e) => setV((s) => applyType(s, e.target.value))}>
                {DC_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </Select>
            </Field>
            {returnable && (
              <Field label="Expected return date *" hint="Overdue challans are highlighted in the list">
                <Input type="date" required min={v.date} value={v.expectedReturnDate} onChange={(e) => set("expectedReturnDate", e.target.value)} />
              </Field>
            )}
            <Field label="Party reference no." hint="Their PO / enquiry / challan number">
              <Input value={v.referenceNo} maxLength={100} onChange={(e) => set("referenceNo", e.target.value)} placeholder="e.g. PO/2026/118" />
            </Field>
            <Field label="Reference date">
              <Input type="date" value={v.referenceDate} onChange={(e) => set("referenceDate", e.target.value)} />
            </Field>
            {!(v.challanType === "NON_RETURNABLE" && v.purpose === "SUPPLY") && (
              <Field label="Sales order (optional)" hint={soForParty.length ? undefined : "No open sales orders for this party"}>
                <Select value={v.salesOrderId} onChange={(e) => set("salesOrderId", e.target.value)}>
                  <option value="">— None —</option>
                  {soForParty.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </Select>
              </Field>
            )}
            <Field label="Jobcard (optional)">
              <Select value={v.jobcardId} onChange={(e) => set("jobcardId", e.target.value)}>
                <option value="">— None —</option>
                {jobcards.map((j) => <option key={j.id} value={j.id}>{j.label}</option>)}
              </Select>
            </Field>
            {returnable && v.purpose !== "APPROVAL" && (
              <Field label="Against invoice (optional)" hint="e.g. goods back for repair under warranty">
                <Select value={v.invoiceId} onChange={(e) => set("invoiceId", e.target.value)}>
                  <option value="">— None —</option>
                  {invForParty.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </Select>
              </Field>
            )}
          </div>
          {typeError && <p className="mt-3 text-xs text-rose-600">{typeError}</p>}
        </section>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-800">Ship to / place of supply</h2>
              {party && (
                <button type="button" onClick={() => setV((s) => choosePartyFor(s, s.partyId))}
                  className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline">
                  <MapPin className="h-3.5 w-3.5" /> Use party address
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Consignee name" className="sm:col-span-2">
                <Input value={v.shipToName} maxLength={200} onChange={(e) => set("shipToName", e.target.value)} placeholder="Defaults to the party name" />
              </Field>
              <Field label="Delivery address" className="sm:col-span-2">
                <Textarea value={v.shipToAddress} maxLength={600} rows={3} onChange={(e) => set("shipToAddress", e.target.value)} placeholder="Defaults to the party's shipping / billing address" />
              </Field>
              <Field label="State (place of supply)">
                <Select value={v.shipToStateCode} onChange={(e) => set("shipToStateCode", e.target.value)}>
                  <option value="">— Select state —</option>
                  {states.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                </Select>
              </Field>
            </div>
          </section>

          <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <h2 className="mb-4 text-sm font-semibold text-slate-800">Transport</h2>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Mode">
                <Select value={v.transportMode} onChange={(e) => set("transportMode", e.target.value)}>
                  <option value="">— Select —</option>
                  {TRANSPORT_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                </Select>
              </Field>
              <Field label="Transporter">
                <Input value={v.transporterName} maxLength={200} onChange={(e) => set("transporterName", e.target.value)} placeholder="e.g. Vaitarna Road Lines" />
              </Field>
              <Field label="Vehicle no.">
                <Input value={v.vehicleNo} maxLength={20} onChange={(e) => set("vehicleNo", e.target.value.toUpperCase())} placeholder="MH12 AB 1234" />
              </Field>
              <Field label="LR / docket no.">
                <Input value={v.lrNo} maxLength={50} onChange={(e) => set("lrNo", e.target.value)} />
              </Field>
              <Field label="E-way bill no." hint={`12 digits · needed above ${fmtMoney(EWAY_BILL_THRESHOLD)}`}>
                <Input value={v.ewayBillNo} maxLength={14} inputMode="numeric" onChange={(e) => set("ewayBillNo", e.target.value.replace(/[^\d\s]/g, ""))} placeholder="from the NIC portal" />
              </Field>
              <Field label="Driver name">
                <Input value={v.driverName} maxLength={100} onChange={(e) => set("driverName", e.target.value)} />
              </Field>
              <Field label="Driver phone">
                <Input value={v.driverPhone} maxLength={20} inputMode="tel" onChange={(e) => set("driverPhone", e.target.value)} />
              </Field>
            </div>
          </section>
        </div>

        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-800">Goods</h2>
            <span className="text-xs text-slate-500">Pick an item to fill HSN, unit, rate and GST — or type a description for goods that are not in the item master.</span>
          </div>
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="w-8 px-2 py-2 text-left font-semibold">#</th>
                  <th className="px-2 py-2 text-left font-semibold">Item</th>
                  <th className="px-2 py-2 text-left font-semibold">Description *</th>
                  <th className="px-2 py-2 text-left font-semibold">HSN</th>
                  <th className="px-2 py-2 text-left font-semibold">Unit</th>
                  <th className="px-2 py-2 text-right font-semibold">Qty *</th>
                  <th className="px-2 py-2 text-right font-semibold">Rate</th>
                  <th className="px-2 py-2 text-right font-semibold">Value</th>
                  <th className="px-2 py-2 text-right font-semibold">GST %</th>
                  <th className="px-2 py-2 text-left font-semibold">Remarks</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {v.lines.map((l, i) => {
                  const si = stockIssues[i];
                  const value = (Number(l.qty) || 0) * (Number(l.rate) || 0);
                  return (
                    <tr key={i} className="align-top">
                      <td className="px-2 py-2 text-xs text-slate-400">{i + 1}</td>
                      <td className="px-2 py-1.5">
                        <SearchableSelect options={itemOptions} value={l.itemId} ariaLabel={`Item for line ${i + 1}`}
                          onChange={(id) => setLine(i, "itemId", id)} placeholder="Search item…" className="min-w-56" inputClassName="!py-1" />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input value={l.description} maxLength={300} onChange={(e) => setLine(i, "description", e.target.value)} className="!py-1 min-w-44" placeholder="What is being sent" />
                      </td>
                      <td className="px-2 py-1.5"><Input value={l.hsnCode} maxLength={8} inputMode="numeric" onChange={(e) => setLine(i, "hsnCode", e.target.value.replace(/\D/g, ""))} className="!py-1 !w-24" /></td>
                      <td className="px-2 py-1.5"><Input value={l.uom} maxLength={20} onChange={(e) => setLine(i, "uom", e.target.value.toUpperCase())} className="!py-1 !w-16" /></td>
                      <td className="px-2 py-1.5 text-right">
                        <Input type="number" step="any" min="0" value={l.qty} onChange={(e) => setLine(i, "qty", e.target.value)} className="!py-1 !w-24 text-right" />
                        {si && (
                          <div className={`mt-0.5 text-[11px] ${si.short ? "font-medium text-rose-600" : "text-slate-400"}`}>
                            {si.short ? `only ${fmtQty(si.onHand)} in stock` : `${fmtQty(si.onHand)} in stock`}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-1.5"><Input type="number" step="any" min="0" value={l.rate} onChange={(e) => setLine(i, "rate", e.target.value)} className="!py-1 !w-24 text-right" /></td>
                      <td className="px-2 py-2 text-right tabular-nums text-slate-700">{fmtMoney(value)}</td>
                      <td className="px-2 py-1.5"><Input type="number" step="any" min="0" max="100" value={l.gstRate} onChange={(e) => setLine(i, "gstRate", e.target.value)} className="!py-1 !w-16 text-right" /></td>
                      <td className="px-2 py-1.5"><Input value={l.remarks} maxLength={300} onChange={(e) => setLine(i, "remarks", e.target.value)} className="!py-1 min-w-32" /></td>
                      <td className="px-2 py-2">
                        <button type="button" aria-label={`Remove line ${i + 1}`}
                          onClick={() => setV((s) => ({ ...s, lines: s.lines.length > 1 ? s.lines.filter((_, x) => x !== i) : [blankDcLine()] }))}
                          className="text-slate-400 hover:text-rose-500"><Trash2 className="h-4 w-4" /></button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="bg-slate-50 text-sm font-semibold text-slate-800">
                  <td colSpan={5} className="px-2 py-2 text-right">Total</td>
                  <td className="px-2 py-2 text-right tabular-nums">{fmtQty(totals.qty)}</td>
                  <td />
                  <td className="px-2 py-2 text-right tabular-nums">{fmtMoney(totals.value)}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            </table>
          </div>
          <Button variant="ghost" size="sm" className="mt-2" onClick={() => setV((s) => ({ ...s, lines: [...s.lines, blankDcLine()] }))}>
            <Plus className="h-3.5 w-3.5" /> Add line
          </Button>
          <div className="mt-3 space-y-2">
            {ewayMissing && (
              <p className="flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                Consignment value is above {fmtMoney(EWAY_BILL_THRESHOLD)} — generate an e-way bill on the NIC portal and enter its number before the goods move.
              </p>
            )}
            {anyShort && (
              <p className="flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                Some lines need more than is in {warehouse?.code ?? "the selected store"}. You can save a draft now; issuing needs the stock.
              </p>
            )}
            {v.challanType === "NON_RETURNABLE" && v.purpose === "SUPPLY" && (
              <p className="flex items-start gap-2 rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-800 ring-1 ring-sky-200">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                After issuing, use “Convert to invoice” on the challan to raise the tax invoice for these goods.
              </p>
            )}
          </div>
        </section>

        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-4 text-sm font-semibold text-slate-800">Notes &amp; terms</h2>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Field label="Internal notes" hint="Not printed — closing and cancellation notes are added here too">
              <Textarea value={v.notes} maxLength={2000} onChange={(e) => set("notes", e.target.value)} />
            </Field>
            <Field label="Terms (printed on the challan)">
              <Textarea value={v.terms} maxLength={2000} onChange={(e) => set("terms", e.target.value)} />
            </Field>
          </div>
        </section>
      </div>
    </form>
  );
}
