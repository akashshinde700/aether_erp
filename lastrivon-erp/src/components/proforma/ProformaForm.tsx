"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarClock, Info, LoaderCircle, Plus, Save, Send, Trash2, TriangleAlert } from "lucide-react";
import { Button, Card, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { fmtMoney } from "@/lib/format";
import { rupeesInWords } from "@/lib/words";
import { STATE_OPTIONS, stateLabel } from "@/lib/partyMaster";
import {
  MAX_LINES, MAX_VALIDITY_DAYS, addDaysISO, advanceRequestedAmount, computeProformaTotals, daysBetweenISO,
  isInterState, isPaisaRate, taxZoneError,
} from "./meta";
import {
  blankProformaLine, proformaBody, type AdvanceMode, type ProformaFormValues, type ProformaItemOpt,
  type ProformaLineValues, type ProformaPartyOpt, type ProformaSourceLinks,
} from "./formTypes";

type Props = {
  mode: "create" | "edit";
  proformaId?: number;
  /** Current status when editing (a draft can be saved and sent in one go). */
  status?: string;
  initial: ProformaFormValues;
  parties: ProformaPartyOpt[];
  items: ProformaItemOpt[];
  companyState: number;
  sources: ProformaSourceLinks;
  /** Why the customer cannot be changed on this edit (sent already, or advances recorded); the server enforces it too. */
  partyLocked?: string | null;
};

const numInput = "px-2 py-1.5 text-right tabular-nums";
const ADVANCE_MODES: { value: AdvanceMode; label: string }[] = [
  { value: "NONE", label: "No advance" },
  { value: "PCT", label: "% of total" },
  { value: "AMOUNT", label: "Fixed amount" },
];

function lineHasData(l: ProformaLineValues) {
  return Boolean(l.itemId || l.description.trim() || l.rate.trim());
}

/** Create / edit form for a proforma invoice with live GST totals (same maths as the server). */
export function ProformaForm({ mode, proformaId, status, initial, parties, items, companyState, sources, partyLocked = null }: Props) {
  const router = useRouter();
  const [v, setV] = useState<ProformaFormValues>(initial);
  const [busy, setBusy] = useState<"" | "save" | "send">("");
  const [error, setError] = useState("");
  const [touched, setTouched] = useState(false);

  const set = (patch: Partial<ProformaFormValues>) => setV((prev) => ({ ...prev, ...patch }));
  const setLine = (index: number, patch: Partial<ProformaLineValues>) =>
    setV((prev) => ({ ...prev, lines: prev.lines.map((l, i) => (i === index ? { ...l, ...patch } : l)) }));

  const itemById = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);
  const party = parties.find((p) => String(p.id) === v.partyId) ?? null;
  const linked = Boolean(sources.quotation || sources.salesOrder || sources.deal);
  const partyFixed = linked || Boolean(partyLocked);
  const initialItemIds = useMemo(() => new Set(initial.lines.map((l) => l.itemId).filter(Boolean)), [initial.lines]);

  const partyOptions: SearchSelectOption[] = useMemo(() => parties.map((p) => ({
    value: p.id,
    label: p.name,
    sub: [p.code, p.gstin ?? "Unregistered", p.stateCode ? stateLabel(p.stateCode) : null].filter(Boolean).join(" · "),
    keywords: [p.city, p.gstin].filter(Boolean).join(" "),
    disabled: !p.isActive && String(p.id) !== initial.partyId,
  })), [parties, initial.partyId]);
  const itemOptions: SearchSelectOption[] = useMemo(() => items.map((i) => ({
    value: i.id,
    label: `${i.code} · ${i.name}`,
    sub: [i.hsnCode ? `HSN ${i.hsnCode}` : null, `GST ${i.gstRate}%`, i.rate ? fmtMoney(i.rate) : null].filter(Boolean).join(" · "),
    disabled: !i.isActive && !initialItemIds.has(String(i.id)),
  })), [items, initialItemIds]);

  const pos = v.placeOfSupplyStateCode ? Number(v.placeOfSupplyStateCode) : party?.stateCode ?? companyState;
  const interState = isInterState(pos, companyState);
  const zoneError = party ? taxZoneError(pos, party.stateCode, companyState, stateLabel) : null;

  const gstOf = (l: ProformaLineValues) => (l.gstRate.trim() !== "" ? l.gstRate : String(itemById.get(l.itemId)?.gstRate ?? 0));
  const totals = useMemo(
    () => computeProformaTotals(v.lines.map((l) => ({ qty: l.qty || 0, rate: l.rate || 0, discountPct: l.discountPct || 0, gstRate: gstOf(l) })), interState, v.roundToRupee),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [v.lines, interState, v.roundToRupee, itemById],
  );

  const validDays = v.date && v.validUntil ? daysBetweenISO(v.date, v.validUntil) : null;
  const validityError = validDays === null ? null
    : validDays < 0 ? "“Valid until” cannot be before the proforma date"
      : validDays > MAX_VALIDITY_DAYS ? `A proforma can be valid for at most ${MAX_VALIDITY_DAYS} days` : null;

  const pctValue = Number(v.advanceRequestedPct);
  const amountValue = Number(v.advanceRequestedAmount);
  const advanceAmount = v.advanceMode === "PCT" ? advanceRequestedAmount(totals.total, pctValue, null)
    : v.advanceMode === "AMOUNT" ? (Number.isFinite(amountValue) && amountValue > 0 ? amountValue : null) : null;
  const advanceError = v.advanceMode === "PCT" && v.advanceRequestedPct.trim() !== "" && !(pctValue > 0 && pctValue <= 100)
    ? "The advance percentage must be more than 0 and at most 100"
    : v.advanceMode === "AMOUNT" && v.advanceRequestedAmount.trim() !== "" && amountValue > totals.total && totals.total > 0
      ? "The advance cannot exceed the proforma total" : null;

  const lineErrors = v.lines.map((l) => {
    if (!lineHasData(l)) return null;
    if (!l.itemId) return "Pick an item — a tax invoice needs one for HSN, GST and stock";
    const qty = Number(l.qty);
    if (!(qty > 0)) return "Quantity must be more than zero";
    if (l.rate.trim() === "" || !(Number(l.rate) >= 0)) return "Enter the rate";
    if (!isPaisaRate(Number(l.rate))) return "The rate can have at most 2 decimals (paise)";
    const disc = Number(l.discountPct || 0);
    if (!(disc >= 0 && disc <= 100)) return "Discount must be between 0 and 100%";
    const gst = Number(gstOf(l));
    if (!(gst >= 0 && gst <= 100)) return "GST rate must be between 0 and 100%";
    return null;
  });
  /** Items on the form without an HSN / SAC code on the item master (the tax invoice prints that code). */
  const missingHsn = [...new Set(v.lines.filter((l) => l.itemId && !itemById.get(l.itemId)?.hsnCode).map((l) => itemById.get(l.itemId)?.code).filter(Boolean))];

  function changeDate(next: string) {
    // Keep the validity length when the proforma date moves (default: 15 days).
    const days = v.date && v.validUntil ? daysBetweenISO(v.date, v.validUntil) : null;
    set({ date: next, ...(next && days !== null && days >= 0 ? { validUntil: addDaysISO(next, days) } : {}) });
  }

  function pickParty(value: string) {
    const p = parties.find((x) => String(x.id) === value);
    set({ partyId: value, placeOfSupplyStateCode: p?.stateCode ? String(p.stateCode) : "" });
  }

  function pickItem(index: number, value: string) {
    const it = itemById.get(value);
    const prev = v.lines[index];
    const prevItem = itemById.get(prev.itemId);
    if (!it) { setLine(index, { itemId: value }); return; }
    setLine(index, {
      itemId: value,
      description: !prev.description.trim() || prev.description === prevItem?.name ? it.name : prev.description,
      hsnCode: it.hsnCode ?? "",
      uom: it.uom ?? "",
      gstRate: String(it.gstRate),
      rate: prev.rate.trim() && Number(prev.rate) > 0 ? prev.rate : it.rate ? String(it.rate) : prev.rate,
    });
  }

  function addLine() {
    if (v.lines.length >= MAX_LINES) return;
    set({ lines: [...v.lines, blankProformaLine()] });
  }
  function removeLine(index: number) {
    const next = v.lines.filter((_, i) => i !== index);
    set({ lines: next.length ? next : [blankProformaLine()] });
  }

  async function save(andSend: boolean) {
    setTouched(true);
    setError("");
    const filled = v.lines.filter(lineHasData);
    const problem = !v.partyId ? "Select the customer"
      : !filled.length ? "Add at least one line"
        : zoneError ?? validityError ?? advanceError
          ?? (() => { const i = lineErrors.findIndex(Boolean); return i >= 0 ? `Line ${i + 1}: ${lineErrors[i]}` : null; })()
          ?? (totals.total > 0 ? null : "The proforma total must be more than zero");
    if (problem) { setError(problem); return; }
    setBusy(andSend ? "send" : "save");
    try {
      const create = mode === "create";
      const res = await fetch(create ? "/api/proforma-invoices" : `/api/proforma-invoices/${proformaId}`, {
        method: create ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(proformaBody(v, create && andSend ? { sendNow: true } : {})),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      const id = create ? Number(data.id) : proformaId;
      if (!create && andSend) {
        const sent = await fetch(`/api/proforma-invoices/${id}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        const sentData = await sent.json().catch(() => ({}));
        if (!sent.ok) throw new Error(`Saved, but not marked as sent: ${sentData.error || "send failed"}`);
      }
      router.push(`/proforma-invoices/${id}`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
      setBusy("");
    }
  }

  const sourceChips = [
    sources.deal && { href: `/crm/deals/${sources.deal.id}`, label: `Deal ${sources.deal.number}`, sub: sources.deal.name },
    sources.quotation && { href: `/quotations/${sources.quotation.id}`, label: `Quotation ${sources.quotation.number}` },
    sources.salesOrder && { href: `/sales-orders/${sources.salesOrder.id}`, label: `Sales order ${sources.salesOrder.number}` },
  ].filter(Boolean) as { href: string; label: string; sub?: string }[];

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(false); }} noValidate>
      <Card title="Customer and validity">
        {sourceChips.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span className="font-medium text-slate-500">Raised against</span>
            {sourceChips.map((c) => (
              <Link key={c.href} href={c.href} className="rounded-full bg-indigo-50 px-2.5 py-1 font-medium text-indigo-700 ring-1 ring-inset ring-indigo-200 hover:bg-indigo-100">
                {c.label}{c.sub ? <span className="font-normal text-indigo-500"> · {c.sub}</span> : null}
              </Link>
            ))}
          </div>
        )}
        <div className="grid gap-4 md:grid-cols-3">
          <div className="md:col-span-2">
            <span className="mb-1 block text-xs font-medium text-slate-600">Customer</span>
            <SearchSelect
              value={v.partyId}
              onChange={(value) => pickParty(value)}
              options={partyOptions}
              placeholder="Search customer by name, code or GSTIN"
              label="Customer"
              required
              disabled={partyFixed}
              clearable={!partyFixed}
            />
            <span className="mt-1 block text-[11px] text-slate-400">
              {linked ? "The customer comes from the linked document." : partyLocked ? partyLocked : party ? `${party.gstin ? `GSTIN ${party.gstin}` : "Unregistered (no GSTIN)"}${party.stateCode ? ` · ${stateLabel(party.stateCode)}` : ""}` : "Customers and parties marked as both customer and supplier."}
            </span>
          </div>
          <Field label="Customer reference (PO / enquiry no.)">
            <Input value={v.customerRef} maxLength={100} onChange={(e) => set({ customerRef: e.target.value })} placeholder="Optional" />
          </Field>
          <Field label="Proforma date">
            <Input type="date" value={v.date} onChange={(e) => changeDate(e.target.value)} required />
          </Field>
          <div>
            <Field label="Valid until">
              <Input type="date" value={v.validUntil} min={v.date || undefined} onChange={(e) => set({ validUntil: e.target.value })} />
            </Field>
            <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-slate-500">
              <CalendarClock className="h-3 w-3" aria-hidden="true" />
              {[7, 15, 30, 45].map((d) => (
                <button key={d} type="button" disabled={!v.date}
                  onClick={() => set({ validUntil: addDaysISO(v.date, d) })}
                  className="rounded px-1.5 py-0.5 font-medium text-indigo-600 hover:bg-indigo-50 disabled:opacity-40">
                  {d} days
                </button>
              ))}
              {validDays !== null && !validityError && <span className="ml-1">({validDays} day{validDays === 1 ? "" : "s"})</span>}
            </div>
            {validityError && <p className="mt-1 text-[11px] font-medium text-rose-600">{validityError}</p>}
          </div>
          <div>
            <Field label="Place of supply">
              <Select value={v.placeOfSupplyStateCode || (party?.stateCode ? String(party.stateCode) : "")}
                onChange={(e) => set({ placeOfSupplyStateCode: e.target.value })}>
                <option value="">{`Company state (${stateLabel(companyState)})`}</option>
                {STATE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </Field>
            <p className={`mt-1 text-[11px] ${zoneError ? "font-medium text-rose-600" : "text-slate-500"}`}>
              {zoneError ?? (interState ? "Inter-state supply: IGST" : "Intra-state supply: CGST + SGST")}
            </p>
          </div>
        </div>
      </Card>

      <Card title="Lines" actions={<span className="text-xs text-slate-400">{v.lines.filter(lineHasData).length} of {MAX_LINES} lines</span>}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1080px] border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="w-8 px-2 py-2 text-left">#</th>
                <th className="w-64 px-2 py-2 text-left">Item</th>
                <th className="px-2 py-2 text-left">Description</th>
                <th className="w-20 px-2 py-2 text-left" title="From the item master">HSN / SAC</th>
                <th className="w-20 px-2 py-2 text-right">Qty</th>
                <th className="w-16 px-2 py-2 text-left">UOM</th>
                <th className="w-28 px-2 py-2 text-right">Rate</th>
                <th className="w-20 px-2 py-2 text-right">Disc %</th>
                <th className="w-20 px-2 py-2 text-right">GST %</th>
                <th className="w-28 px-2 py-2 text-right">Taxable</th>
                <th className="w-28 px-2 py-2 text-right">Total</th>
                <th className="relative w-10 px-2 py-2"><span className="sr-only">Remove</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {v.lines.map((l, i) => {
                const calc = totals.lines[i];
                const err = touched ? lineErrors[i] : null;
                const item = l.itemId ? itemById.get(l.itemId) : undefined;
                return (
                  <tr key={l.key} className="align-top">
                    <td className="px-2 py-2 text-xs text-slate-400">{i + 1}</td>
                    <td className="px-2 py-1.5">
                      <SearchSelect value={l.itemId} onChange={(value) => pickItem(i, value)} options={itemOptions}
                        placeholder="Search item" label={`Item, line ${i + 1}`} className="py-1.5" />
                      {err && <p className="mt-1 text-[11px] font-medium text-rose-600">{err}</p>}
                    </td>
                    <td className="px-2 py-1.5">
                      <Input value={l.description} maxLength={300} onChange={(e) => setLine(i, { description: e.target.value })} className="px-2 py-1.5" placeholder="Defaults to the item name" aria-label={`Description, line ${i + 1}`} />
                    </td>
                    <td className="px-2 py-2 text-xs tabular-nums text-slate-600">
                      {/* From the item master, as on the tax invoice (read only). */}
                      {l.itemId
                        ? (item?.hsnCode ?? <span className="font-medium text-amber-700" title="No HSN / SAC code on the item master">None</span>)
                        : <span className="text-slate-300">-</span>}
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" min="0" step="any" value={l.qty} onChange={(e) => setLine(i, { qty: e.target.value })} className={numInput} aria-label={`Quantity, line ${i + 1}`} />
                    </td>
                    <td className="px-2 py-2 text-xs text-slate-600">{l.itemId ? (item?.uom ?? "-") : <span className="text-slate-300">-</span>}</td>
                    <td className="px-2 py-1.5">
                      <Input type="number" min="0" step="any" value={l.rate} onChange={(e) => setLine(i, { rate: e.target.value })} className={numInput} aria-label={`Rate, line ${i + 1}`} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" min="0" max="100" step="any" value={l.discountPct} onChange={(e) => setLine(i, { discountPct: e.target.value })} className={numInput} placeholder="0" aria-label={`Discount %, line ${i + 1}`} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Input type="number" min="0" max="100" step="any" value={l.gstRate} onChange={(e) => setLine(i, { gstRate: e.target.value })} className={numInput} placeholder={l.itemId ? String(itemById.get(l.itemId)?.gstRate ?? "") : ""} aria-label={`GST %, line ${i + 1}`} />
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums text-slate-700">
                      {lineHasData(l) ? fmtMoney(calc?.taxableValue ?? 0) : "-"}
                      {calc && calc.discount > 0 && <div className="text-[11px] text-slate-400">less {fmtMoney(calc.discount)}</div>}
                    </td>
                    <td className="px-2 py-2 text-right font-medium tabular-nums text-slate-900">
                      {lineHasData(l) ? fmtMoney(calc?.lineTotal ?? 0) : "-"}
                    </td>
                    <td className="px-1 py-1.5 text-right">
                      <button type="button" onClick={() => removeLine(i)} title="Remove line"
                        className="relative rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600">
                        <Trash2 className="h-4 w-4" aria-hidden="true" /><span className="sr-only">Remove line {i + 1}</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex flex-wrap items-start justify-between gap-6">
          <div className="space-y-2">
            <Button variant="secondary" size="sm" onClick={addLine} disabled={v.lines.length >= MAX_LINES}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add line
            </Button>
            <p className="max-w-md text-[11px] text-slate-400">HSN / SAC and unit come from the item master, as on the tax invoice.</p>
            {missingHsn.length > 0 && (
              <p className="flex max-w-md items-start gap-1 text-[11px] font-medium text-amber-700">
                <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                No HSN / SAC code on the item master for {missingHsn.join(", ")} — the proforma and its tax invoice print it blank until the code is set (HSN approvals).
              </p>
            )}
          </div>
          <div className="w-full max-w-sm space-y-1 text-sm">
            <Row label="Subtotal (qty × rate)" value={fmtMoney(totals.subtotal)} />
            {totals.discountTotal > 0 && <Row label="Discount" value={`- ${fmtMoney(totals.discountTotal)}`} />}
            <Row label="Taxable value" value={fmtMoney(totals.taxable)} strong />
            {interState
              ? <Row label="IGST" value={fmtMoney(totals.igstTotal)} />
              : <><Row label="CGST" value={fmtMoney(totals.cgstTotal)} /><Row label="SGST" value={fmtMoney(totals.sgstTotal)} /></>}
            <label className="flex items-center justify-between gap-2 text-slate-600">
              <span className="flex items-center gap-2">
                <input type="checkbox" checked={v.roundToRupee} onChange={(e) => set({ roundToRupee: e.target.checked })} className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600" />
                Round off to the rupee
              </span>
              <span className="tabular-nums">{totals.roundOff === 0 ? fmtMoney(0) : `${totals.roundOff > 0 ? "+" : "-"} ${fmtMoney(Math.abs(totals.roundOff))}`}</span>
            </label>
            <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
              <span>Total</span><span className="tabular-nums">{fmtMoney(totals.total)}</span>
            </div>
            {totals.total > 0 && <p className="text-right text-[11px] italic text-slate-500">{rupeesInWords(totals.total)}</p>}
          </div>
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Advance requested">
          <div className="flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1 text-sm" role="radiogroup" aria-label="Advance requested">
            {ADVANCE_MODES.map((m) => (
              <button key={m.value} type="button" role="radio" aria-checked={v.advanceMode === m.value}
                onClick={() => set({ advanceMode: m.value })}
                className={`flex-1 rounded-md px-3 py-1.5 font-medium ${v.advanceMode === m.value ? "bg-white text-indigo-700 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}>
                {m.label}
              </button>
            ))}
          </div>
          {v.advanceMode === "PCT" && (
            <Field label="Advance (% of the proforma total)" className="mt-3">
              <Input type="number" min="0" max="100" step="any" value={v.advanceRequestedPct} onChange={(e) => set({ advanceRequestedPct: e.target.value })} placeholder="e.g. 30" />
            </Field>
          )}
          {v.advanceMode === "AMOUNT" && (
            <Field label="Advance amount (₹)" className="mt-3">
              <Input type="number" min="0" step="any" value={v.advanceRequestedAmount} onChange={(e) => set({ advanceRequestedAmount: e.target.value })} />
            </Field>
          )}
          {advanceError
            ? <p className="mt-2 text-xs font-medium text-rose-600">{advanceError}</p>
            : v.advanceMode !== "NONE" && advanceAmount !== null && (
              <p className="mt-2 text-xs text-slate-600">
                The customer is asked to pay <b className="text-slate-900">{fmtMoney(advanceAmount)}</b> before the order is processed
                {totals.total > 0 ? <> · balance {fmtMoney(Math.max(0, totals.total - advanceAmount))}</> : null}.
              </p>
            )}
          {v.advanceMode === "NONE" && <p className="mt-2 text-xs text-slate-500">The proforma is sent for approval or paperwork only.</p>}
        </Card>
        <Card title="Payment instructions">
          <Textarea rows={4} maxLength={1500} value={v.paymentInstructions} onChange={(e) => set({ paymentInstructions: e.target.value })} aria-label="Payment instructions"
            placeholder="Bank name, account number, IFSC, UPI ID — printed on the proforma" />
          <p className="mt-1 flex items-start gap-1 text-[11px] text-slate-400">
            <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            Printed as the bank details for payment. New proformas start with the instructions used last time.
          </p>
        </Card>
        <Card title="Terms and conditions">
          <Textarea rows={5} maxLength={3000} value={v.terms} onChange={(e) => set({ terms: e.target.value })} aria-label="Terms and conditions" />
        </Card>
        <Card title="Internal notes">
          <Textarea rows={5} maxLength={2000} value={v.notes} onChange={(e) => set({ notes: e.target.value })} aria-label="Internal notes" placeholder="Not printed" />
        </Card>
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {error}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link href={mode === "create" ? "/proforma-invoices" : `/proforma-invoices/${proformaId}`}
          className="rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">Cancel</Link>
        {mode === "create" ? (
          <>
            <Button type="submit" variant="secondary" disabled={busy !== ""}>
              {busy === "save" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />} Save draft
            </Button>
            <Button onClick={() => void save(true)} disabled={busy !== ""}>
              {busy === "send" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="h-4 w-4" aria-hidden="true" />} Save and mark sent
            </Button>
          </>
        ) : (
          <>
            {status === "DRAFT" && (
              <Button variant="secondary" onClick={() => void save(true)} disabled={busy !== ""}>
                {busy === "send" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="h-4 w-4" aria-hidden="true" />} Save and mark sent
              </Button>
            )}
            <Button type="submit" disabled={busy !== ""}>
              {busy === "save" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />} Save changes
            </Button>
          </>
        )}
      </div>
    </form>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={`flex justify-between ${strong ? "font-medium text-slate-800" : "text-slate-600"}`}>
      <span>{label}</span><span className="tabular-nums">{value}</span>
    </div>
  );
}
