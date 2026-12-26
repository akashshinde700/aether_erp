"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect, type SearchSelectOption } from "@/components/SearchSelect";
import { fmtMoney } from "@/lib/format";
import { CHARGE_GST_RATES, computeDocTotals, defaultSupplyType, lineAmount, supplyTaxMode } from "@/lib/salesPricing";
import { lineForPickedItem } from "./editorLine";

/**
 * Round 3 · C4: header + line editor for a quotation.
 *  - mode "edit":   a DRAFT, saved in place with PUT /api/quotations/:id (lines replace all lines);
 *  - mode "revise": the next revision, POST /api/quotations/:id/revise; the old one is superseded.
 * GST per line: blank = the item's rate; the CGST/SGST or IGST split follows the customer's state
 * and is worked out by the server on save (the preview here is an estimate).
 * Round 6: line Disc % (new lines default to the customer's discount), freight / packing with their
 * own GST rate, and terms; totals follow lib/salesPricing like the server.
 */

export type EditorLine = { itemId: string; description: string; qty: string; rate: string; gstRate: string; discountPct?: string };
export type EditorItem = { id: number; code: string; name: string; saleRate: number | null; gstRate: number | null };

type Props = {
  mode: "edit" | "revise";
  quotation: { id: number; number: string };
  nextNumber?: string;
  initial: {
    partyId: number;
    date: string;
    validTill: string;
    salespersonId: string;
    discount: string;
    freight?: string;
    freightGstRate?: string;
    packing?: string;
    packingGstRate?: string;
    terms?: string;
    notes: string;
    lines: EditorLine[];
  };
  parties: { id: number; name: string; isActive: boolean; stateCode?: number | null; gstRegType?: string | null; discountPct?: number | null }[];
  items: EditorItem[];
  salespeople: { id: number; name: string }[];
  /** Company policy: revisions are drafts (send + approval again). */
  requireApproval: boolean;
  /** The company's GST state (CGST + SGST when the customer is in it). */
  companyState?: number;
};

const blankLine = (discountPct = ""): EditorLine => ({ itemId: "", description: "", qty: "", rate: "", gstRate: "", discountPct });
const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function QuotationEditor({ mode, quotation, nextNumber, initial, parties, items, salespeople, requireApproval, companyState = 27 }: Props) {
  const router = useRouter();
  const [partyId, setPartyId] = useState(String(initial.partyId));
  const [date, setDate] = useState(initial.date);
  const [validTill, setValidTill] = useState(initial.validTill);
  const [salespersonId, setSalespersonId] = useState(initial.salespersonId);
  const [discount, setDiscount] = useState(initial.discount);
  const [freight, setFreight] = useState(initial.freight ?? "");
  const [freightGstRate, setFreightGstRate] = useState(initial.freightGstRate || "18");
  const [packing, setPacking] = useState(initial.packing ?? "");
  const [packingGstRate, setPackingGstRate] = useState(initial.packingGstRate || "18");
  const [terms, setTerms] = useState(initial.terms ?? "");
  const [notes, setNotes] = useState(initial.notes);
  const [asDraft, setAsDraft] = useState(requireApproval);
  const [lines, setLines] = useState<EditorLine[]>(initial.lines.length ? initial.lines : [blankLine()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [lineErrors, setLineErrors] = useState<Record<number, string>>({});

  const itemMap = useMemo(() => new Map(items.map((i) => [String(i.id), i])), [items]);
  const itemOptions = useMemo<SearchSelectOption[]>(() => items.map((i) => ({
    value: i.id,
    label: `${i.code} · ${i.name}`,
    sub: [i.saleRate ? fmtMoney(i.saleRate) : null, i.gstRate !== null ? `GST ${i.gstRate}%` : null].filter(Boolean).join(" · ") || undefined,
  })), [items]);
  const partyOptions = useMemo<SearchSelectOption[]>(() => parties.map((p) => ({ value: p.id, label: p.name, disabled: !p.isActive && String(p.id) !== String(initial.partyId) })), [parties, initial.partyId]);

  function setLine(i: number, patch: Partial<EditorLine>) {
    setLines((all) => all.map((l, j) => (j === i ? { ...l, ...patch } : l)));
    setLineErrors((e) => { const n = { ...e }; delete n[i]; return n; });
    setError("");
  }

  function pickItem(i: number, value: string) {
    const cur = lines[i];
    if (value === cur.itemId) return;
    // Typed values stay; the previous item's name / rate and any GST % follow the new item.
    setLine(i, lineForPickedItem(cur, itemMap.get(cur.itemId), itemMap.get(value), value));
  }

  const party = parties.find((p) => String(p.id) === partyId);
  const partyDiscount = party?.discountPct ? String(party.discountPct) : "";
  const totals = useMemo(() => {
    const priced: { amount: number; gstRate: number }[] = [];
    let gross = 0;
    for (const l of lines) {
      const q = num(l.qty);
      const r = num(l.rate);
      if (!(q > 0) || !(r >= 0)) continue;
      const rate = l.gstRate.trim() !== "" ? Number(l.gstRate) : itemMap.get(l.itemId)?.gstRate ?? 18;
      gross += r2(q * r);
      priced.push({ amount: lineAmount(q, r, Number(l.discountPct) || 0), gstRate: Number.isFinite(rate) ? rate : 0 });
    }
    const mode = supplyTaxMode(defaultSupplyType(party?.gstRegType), party?.stateCode ?? companyState, companyState);
    const t = computeDocTotals(priced, mode, Math.max(0, Number(discount) || 0), {
      freight: Number(freight) || 0, freightGstRate: Number(freightGstRate), packing: Number(packing) || 0, packingGstRate: Number(packingGstRate),
    });
    return { ...t, lineDiscounts: r2(gross - t.subtotal), tax: r2(t.cgst + t.sgst + t.igst) };
  }, [lines, discount, freight, freightGstRate, packing, packingGstRate, itemMap, party, companyState]);

  function validate(): { ok: boolean; payloadLines: Record<string, unknown>[] } {
    const errs: Record<number, string> = {};
    const payloadLines: Record<string, unknown>[] = [];
    lines.forEach((l, i) => {
      const empty = !l.itemId && !l.description.trim() && !l.qty.trim() && !l.rate.trim();
      if (empty) return;
      const q = num(l.qty);
      const r = num(l.rate);
      if (!l.itemId && !l.description.trim()) errs[i] = "Pick an item or describe the line";
      else if (!(q > 0)) errs[i] = "Quantity must be more than 0";
      else if (!(r >= 0)) errs[i] = "Enter a rate (0 or more)";
      else if (l.gstRate.trim() !== "" && !(Number(l.gstRate) >= 0 && Number(l.gstRate) <= 28)) errs[i] = "GST % must be between 0 and 28";
      else if ((l.discountPct ?? "").trim() !== "" && !(Number(l.discountPct) >= 0 && Number(l.discountPct) <= 100)) errs[i] = "Discount must be between 0 and 100%";
      payloadLines.push({
        itemId: l.itemId ? Number(l.itemId) : null,
        description: l.description.trim() || itemMap.get(l.itemId)?.name || "",
        qty: q,
        rate: r,
        ...(l.gstRate.trim() !== "" ? { gstRate: Number(l.gstRate) } : {}),
        discountPct: Number(l.discountPct) || 0,
      });
    });
    setLineErrors(errs);
    if (Object.keys(errs).length) { setError("Fix the highlighted lines"); return { ok: false, payloadLines }; }
    if (!payloadLines.length) { setError("Add at least one line"); return { ok: false, payloadLines }; }
    if (!partyId) { setError("Select a customer"); return { ok: false, payloadLines }; }
    if (!date) { setError("Enter the quotation date"); return { ok: false, payloadLines }; }
    if (validTill && validTill < date) { setError("Valid till can't be before the quotation date"); return { ok: false, payloadLines }; }
    if (discount.trim() && !(Number(discount) >= 0)) { setError("Discount must be 0 or more"); return { ok: false, payloadLines }; }
    if ((freight.trim() && !(Number(freight) >= 0)) || (packing.trim() && !(Number(packing) >= 0))) { setError("Freight and packing must be 0 or more"); return { ok: false, payloadLines }; }
    return { ok: true, payloadLines };
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const { ok, payloadLines } = validate();
    if (!ok) return;
    setBusy(true);
    setError("");
    const common = {
      date,
      validTill: validTill || null,
      salespersonId: salespersonId || null,
      discount: Number(discount) || 0,
      freight: Number(freight) || 0,
      freightGstRate: Number(freightGstRate),
      packing: Number(packing) || 0,
      packingGstRate: Number(packingGstRate),
      terms: terms.trim() || null,
      notes: notes.trim() || null,
      lines: payloadLines,
    };
    try {
      const res = mode === "edit"
        ? await fetch(`/api/quotations/${quotation.id}`, {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...common, partyId: Number(partyId) }),
        })
        : await fetch(`/api/quotations/${quotation.id}/revise`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...common, asDraft }),
        });
      const data = (await res.json().catch(() => ({}))) as { id?: number; error?: string };
      if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
      const target = mode === "edit" ? quotation.id : Number(data.id);
      router.push(`/quotations/${Number.isFinite(target) && target > 0 ? target : quotation.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5" data-testid={`quotation-${mode}-form`}>
      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {mode === "edit" ? (
            <Field label="Customer *">
              <SearchSelect value={partyId} onChange={(v) => { setPartyId(v); setError(""); }} options={partyOptions} allowEmpty={false} label="Customer" required />
            </Field>
          ) : (
            <Field label="Customer" hint="A revision keeps the customer of the offer">
              <Input value={parties.find((p) => String(p.id) === partyId)?.name ?? ""} disabled readOnly />
            </Field>
          )}
          <Field label="Date *">
            <Input type="date" value={date} required onChange={(e) => { setDate(e.target.value); setError(""); }} />
          </Field>
          <Field label="Valid till" hint="Blank = the offer never expires; after this day it can't be converted">
            <Input type="date" value={validTill} min={date || undefined} onChange={(e) => { setValidTill(e.target.value); setError(""); }} />
          </Field>
          <Field label="Salesperson" hint="Blank = the customer's salesperson">
            <Select value={salespersonId} onChange={(e) => setSalespersonId(e.target.value)}>
              <option value="">— From customer master —</option>
              {salespeople.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </Select>
          </Field>
          <Field label="Discount (₹, before GST)">
            <Input type="number" min="0" step="any" value={discount} onChange={(e) => { setDiscount(e.target.value); setError(""); }} />
          </Field>
          <Field label="Freight (₹)">
            <div className="flex gap-2">
              <Input type="number" min="0" step="any" value={freight} onChange={(e) => { setFreight(e.target.value); setError(""); }} />
              <div className="w-24 shrink-0">
                <Select value={freightGstRate} aria-label="Freight GST %" onChange={(e) => setFreightGstRate(e.target.value)}>
                  {CHARGE_GST_RATES.map((r) => <option key={r} value={r}>{r}%</option>)}
                </Select>
              </div>
            </div>
          </Field>
          <Field label="Packing (₹)">
            <div className="flex gap-2">
              <Input type="number" min="0" step="any" value={packing} onChange={(e) => { setPacking(e.target.value); setError(""); }} />
              <div className="w-24 shrink-0">
                <Select value={packingGstRate} aria-label="Packing GST %" onChange={(e) => setPackingGstRate(e.target.value)}>
                  {CHARGE_GST_RATES.map((r) => <option key={r} value={r}>{r}%</option>)}
                </Select>
              </div>
            </div>
          </Field>
          {mode === "revise" && (
            <Field label="Revision" hint={requireApproval ? "Company policy: send it and record the customer's approval again" : "Unticked = sent to the customer right away"}>
              <label className="flex h-9 items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" checked={asDraft} disabled={requireApproval} onChange={(e) => setAsDraft(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                Save {nextNumber ?? "the revision"} as a draft
              </label>
            </Field>
          )}
          <Field label="Notes" className="sm:col-span-2 lg:col-span-3">
            <Textarea value={notes} rows={2} maxLength={2000} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <Field label="Terms & conditions" className="sm:col-span-2 lg:col-span-3">
            <Textarea value={terms} rows={3} maxLength={4000} onChange={(e) => setTerms(e.target.value)} />
          </Field>
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-800">Lines</h2>
          <Button size="sm" variant="secondary" onClick={() => setLines((all) => [...all, blankLine(partyDiscount)])}><Plus className="h-3.5 w-3.5" /> Add line</Button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">Item</th>
                <th className="px-3 py-2">Description</th>
                <th className="w-24 px-3 py-2">Qty</th>
                <th className="w-28 px-3 py-2">Rate</th>
                <th className="w-24 px-3 py-2">Disc %</th>
                <th className="w-24 px-3 py-2">GST %</th>
                <th className="w-28 px-3 py-2 text-right">Amount</th>
                <th className="relative w-10 px-3 py-2"><span className="sr-only">Remove</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {lines.map((l, i) => {
                const amount = num(l.qty) > 0 && num(l.rate) >= 0 ? lineAmount(num(l.qty), num(l.rate), Number(l.discountPct) || 0) : 0;
                const itemGst = itemMap.get(l.itemId)?.gstRate;
                return (
                  <tr key={i} className={lineErrors[i] ? "bg-rose-50/50" : undefined}>
                    <td className="px-3 py-2 align-top">
                      <SearchSelect value={l.itemId} onChange={(v) => pickItem(i, v)} options={itemOptions} placeholder="— Free text —" label={`Item for line ${i + 1}`} />
                      {lineErrors[i] && <p className="mt-1 text-[11px] text-rose-700">{lineErrors[i]}</p>}
                    </td>
                    <td className="px-3 py-2 align-top">
                      <Input value={l.description} maxLength={500} aria-label={`Description for line ${i + 1}`} onChange={(e) => setLine(i, { description: e.target.value })} />
                    </td>
                    <td className="px-3 py-2 align-top">
                      <Input type="number" min="0" step="any" value={l.qty} aria-label={`Quantity for line ${i + 1}`} onChange={(e) => setLine(i, { qty: e.target.value })} />
                    </td>
                    <td className="px-3 py-2 align-top">
                      <Input type="number" min="0" step="any" value={l.rate} aria-label={`Rate for line ${i + 1}`} onChange={(e) => setLine(i, { rate: e.target.value })} />
                    </td>
                    <td className="px-3 py-2 align-top">
                      <Input type="number" min="0" max="100" step="any" value={l.discountPct ?? ""} placeholder="0"
                        aria-label={`Discount % for line ${i + 1}`} onChange={(e) => setLine(i, { discountPct: e.target.value })} />
                    </td>
                    <td className="px-3 py-2 align-top">
                      <Input type="number" min="0" max="28" step="any" value={l.gstRate} placeholder={itemGst !== undefined && itemGst !== null ? String(itemGst) : "item"}
                        aria-label={`GST % for line ${i + 1}`} onChange={(e) => setLine(i, { gstRate: e.target.value })} />
                    </td>
                    <td className="px-3 py-2 text-right align-top tabular-nums text-slate-700">{fmtMoney(amount)}</td>
                    <td className="px-3 py-2 align-top">
                      <button type="button" onClick={() => setLines((all) => (all.length > 1 ? all.filter((_, j) => j !== i) : [blankLine(partyDiscount)]))}
                        className="rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 focus:outline-none focus:ring-2 focus:ring-rose-300"
                        aria-label={`Remove line ${i + 1}`}>
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="flex justify-end px-4 py-3">
          <dl className="w-full max-w-xs space-y-1 text-sm">
            <div className="flex justify-between text-slate-600"><dt>Subtotal</dt><dd className="tabular-nums">{fmtMoney(totals.subtotal + totals.lineDiscounts)}</dd></div>
            {totals.lineDiscounts > 0 && <div className="flex justify-between text-slate-600"><dt>Line discounts</dt><dd className="tabular-nums">−{fmtMoney(totals.lineDiscounts)}</dd></div>}
            {totals.discount > 0 && <div className="flex justify-between text-slate-600"><dt>Discount</dt><dd className="tabular-nums">−{fmtMoney(totals.discount)}</dd></div>}
            {totals.freight > 0 && <div className="flex justify-between text-slate-600"><dt>Freight</dt><dd className="tabular-nums">{fmtMoney(totals.freight)}</dd></div>}
            {totals.packing > 0 && <div className="flex justify-between text-slate-600"><dt>Packing</dt><dd className="tabular-nums">{fmtMoney(totals.packing)}</dd></div>}
            <div className="flex justify-between text-slate-600"><dt>Taxable value</dt><dd className="tabular-nums">{fmtMoney(totals.taxableValue)}</dd></div>
            {totals.cgst > 0 && <div className="flex justify-between text-slate-600"><dt>CGST</dt><dd className="tabular-nums">{fmtMoney(totals.cgst)}</dd></div>}
            {totals.sgst > 0 && <div className="flex justify-between text-slate-600"><dt>SGST</dt><dd className="tabular-nums">{fmtMoney(totals.sgst)}</dd></div>}
            {totals.igst > 0 && <div className="flex justify-between text-slate-600"><dt>IGST</dt><dd className="tabular-nums">{fmtMoney(totals.igst)}</dd></div>}
            <div className="flex justify-between text-slate-600"><dt>GST (estimate)</dt><dd className="tabular-nums">{fmtMoney(totals.tax)}</dd></div>
            <div className="flex justify-between border-t border-slate-200 pt-1.5 font-bold text-slate-900"><dt>Total (estimate)</dt><dd className="tabular-nums">{fmtMoney(totals.total)}</dd></div>
            <p className="text-[11px] text-slate-400">The CGST + SGST or IGST split follows the customer&apos;s state and is worked out on save.</p>
          </dl>
        </div>
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" onClick={() => router.push(`/quotations/${quotation.id}`)} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy}>
          {busy ? "Saving…" : mode === "edit" ? "Save draft" : `Create ${nextNumber ?? "revision"}`}
        </Button>
      </div>
    </form>
  );
}
