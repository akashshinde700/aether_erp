"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Calculator, Info, RefreshCcw } from "lucide-react";
import { Button, Card, Field, Input, Textarea } from "@/components/ui";
import { inr, priceQuote } from "@/lib/rfq";
import { callApi, ErrorNote } from "./dialogs";

export type QuoteFormLine = {
  rfqLineId: number;
  lineNo: number;
  label: string;
  specs: string | null;
  qty: number;
  uom: string | null;
  defaultGst: number;
};
export type QuoteLineValues = {
  rate: string;
  discountPct: string;
  gstRate: string;
  qty: string;
  make: string;
  leadTimeDays: string;
  moq: string;
  remarks: string;
};
export type QuoteFormValues = {
  quoteRef: string;
  quoteDate: string;
  validUntil: string;
  deliveryDays: string;
  freight: string;
  otherCharges: string;
  paymentTerms: string;
  deliveryTerms: string;
  warranty: string;
  notes: string;
  lines: Record<number, QuoteLineValues>;
};

const numOrNull = (s: string) => (s.trim() === "" ? null : Number(s));
const isWhole = (s: string) => s.trim() === "" || (/^\d+$/.test(s.trim()) && Number(s) <= 3650);

function validate(v: QuoteFormValues, lines: QuoteFormLine[], ctx: { today: string; rfqDate: string }): Record<string, string> {
  const e: Record<string, string> = {};
  if (!v.quoteDate) e.quoteDate = "Enter the quote date";
  else if (v.quoteDate > ctx.today) e.quoteDate = "Cannot be in the future";
  else if (v.quoteDate < ctx.rfqDate) e.quoteDate = "Before the RFQ date";
  if (v.validUntil && v.quoteDate && v.validUntil < v.quoteDate) e.validUntil = "Ends before the quote date";
  if (!isWhole(v.deliveryDays)) e.deliveryDays = "Whole days, 0–3650";
  for (const k of ["freight", "otherCharges"] as const) {
    const n = numOrNull(v[k]);
    if (n !== null && (!Number.isFinite(n) || n < 0)) e[k] = "Cannot be negative";
  }
  let quoted = 0;
  for (const l of lines) {
    const x = v.lines[l.rfqLineId];
    if (!x || x.rate.trim() === "") continue;
    quoted += 1;
    const rate = Number(x.rate);
    if (!Number.isFinite(rate) || rate < 0) e[`l.${l.rfqLineId}.rate`] = "≥ 0";
    const d = numOrNull(x.discountPct);
    if (d !== null && (!Number.isFinite(d) || d < 0 || d > 100)) e[`l.${l.rfqLineId}.discountPct`] = "0–100";
    const g = numOrNull(x.gstRate);
    if (g !== null && (!Number.isFinite(g) || g < 0 || g > 100)) e[`l.${l.rfqLineId}.gstRate`] = "0–100";
    const q = numOrNull(x.qty);
    if (q !== null && (!Number.isFinite(q) || q <= 0)) e[`l.${l.rfqLineId}.qty`] = "> 0";
    if (!isWhole(x.leadTimeDays)) e[`l.${l.rfqLineId}.leadTimeDays`] = "Whole days";
    const m = numOrNull(x.moq);
    if (m !== null && (!Number.isFinite(m) || m <= 0)) e[`l.${l.rfqLineId}.moq`] = "> 0";
  }
  if (!quoted) e.lines = "Enter a rate for at least one line (leave a rate empty when the supplier did not quote that line)";
  return e;
}

/** Record or revise one supplier's quote against an RFQ, with live landed-cost totals. */
export function QuoteForm({
  rfqId, rfqDate, partyId, partyName, quoteId, version, lines, initial, today, interState,
}: {
  rfqId: number;
  rfqDate: string;
  partyId: number;
  partyName: string;
  quoteId?: number;
  version?: string;
  lines: QuoteFormLine[];
  initial: QuoteFormValues;
  today: string;
  /** Supplier in another state: GST is charged as IGST. */
  interState: boolean;
}) {
  const router = useRouter();
  const [v, setV] = useState<QuoteFormValues>(initial);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState("");
  const errors = useMemo(() => validate(v, lines, { today, rfqDate }), [v, lines, today, rfqDate]);
  const err = (k: string) => (submitted ? errors[k] : undefined);

  const priced = useMemo(() => {
    const quoted = lines.filter((l) => v.lines[l.rfqLineId]?.rate.trim());
    return priceQuote(
      quoted.map((l) => {
        const x = v.lines[l.rfqLineId];
        return {
          key: l.rfqLineId,
          qty: numOrNull(x.qty) ?? l.qty,
          rate: Number(x.rate) || 0,
          discountPct: Number(x.discountPct) || 0,
          gstRate: x.gstRate.trim() === "" ? l.defaultGst : Number(x.gstRate) || 0,
        };
      }),
      Number(v.freight) || 0,
      Number(v.otherCharges) || 0,
    );
  }, [v, lines]);
  const pricedOf = (id: number) => priced.lines.find((p) => p.key === id);

  const setLine = (id: number, patch: Partial<QuoteLineValues>) =>
    setV((p) => ({ ...p, lines: { ...p.lines, [id]: { ...p.lines[id], ...patch } } }));

  async function submit() {
    setSubmitted(true);
    setServerError("");
    if (Object.keys(errors).length) return;
    setBusy(true);
    const body = {
      rfqId,
      partyId,
      version,
      quoteRef: v.quoteRef,
      quoteDate: v.quoteDate,
      validUntil: v.validUntil,
      deliveryDays: v.deliveryDays,
      freight: v.freight,
      otherCharges: v.otherCharges,
      paymentTerms: v.paymentTerms,
      deliveryTerms: v.deliveryTerms,
      warranty: v.warranty,
      notes: v.notes,
      lines: lines
        .filter((l) => v.lines[l.rfqLineId]?.rate.trim())
        .map((l) => {
          const x = v.lines[l.rfqLineId];
          return {
            rfqLineId: l.rfqLineId,
            rate: x.rate,
            discountPct: x.discountPct,
            gstRate: x.gstRate.trim() === "" ? l.defaultGst : x.gstRate,
            qty: x.qty,
            make: x.make,
            leadTimeDays: x.leadTimeDays,
            moq: x.moq,
            remarks: x.remarks,
          };
        }),
    };
    const res = quoteId
      ? await callApi(`/api/supplier-quotes/${quoteId}`, "PUT", body)
      : await callApi("/api/supplier-quotes", "POST", body);
    setBusy(false);
    if (!res.ok) {
      setServerError(res.data?.error || "Could not save the quote");
      return;
    }
    router.push(`/rfqs/${rfqId}/quotes/${quoteId ?? res.data.id}`);
    router.refresh();
  }

  const cellErr = (id: number, k: string) => err(`l.${id}.${k}`);

  return (
    <form className="space-y-4" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <Card title={`Quote from ${partyName}`}>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Supplier's quote ref.">
            <Input value={v.quoteRef} maxLength={60} placeholder="e.g. MM/Q/2026/118" onChange={(e) => setV({ ...v, quoteRef: e.target.value })} />
          </Field>
          <Field label="Quote date">
            <Input type="date" value={v.quoteDate} min={rfqDate} max={today} onChange={(e) => setV({ ...v, quoteDate: e.target.value })} aria-invalid={Boolean(err("quoteDate"))} />
            {err("quoteDate") && <span className="mt-1 block text-[11px] text-rose-600">{err("quoteDate")}</span>}
          </Field>
          <Field label="Valid until">
            <Input type="date" value={v.validUntil} min={v.quoteDate || rfqDate} onChange={(e) => setV({ ...v, validUntil: e.target.value })} aria-invalid={Boolean(err("validUntil"))} />
            {err("validUntil") && <span className="mt-1 block text-[11px] text-rose-600">{err("validUntil")}</span>}
          </Field>
          <Field label="Delivery (days from PO)">
            <Input type="number" inputMode="numeric" min={0} max={3650} step={1} value={v.deliveryDays} onChange={(e) => setV({ ...v, deliveryDays: e.target.value })} aria-invalid={Boolean(err("deliveryDays"))} />
            {err("deliveryDays") && <span className="mt-1 block text-[11px] text-rose-600">{err("deliveryDays")}</span>}
          </Field>
          <Field label="Freight (₹, excl. GST)">
            <Input type="number" inputMode="decimal" min={0} step="any" value={v.freight} onChange={(e) => setV({ ...v, freight: e.target.value })} aria-invalid={Boolean(err("freight"))} />
            {err("freight") && <span className="mt-1 block text-[11px] text-rose-600">{err("freight")}</span>}
          </Field>
          <Field label="Packing / other charges (₹)">
            <Input type="number" inputMode="decimal" min={0} step="any" value={v.otherCharges} onChange={(e) => setV({ ...v, otherCharges: e.target.value })} aria-invalid={Boolean(err("otherCharges"))} />
            {err("otherCharges") && <span className="mt-1 block text-[11px] text-rose-600">{err("otherCharges")}</span>}
          </Field>
          <Field label="Payment terms">
            <Input value={v.paymentTerms} maxLength={300} placeholder="e.g. 30 days from invoice" onChange={(e) => setV({ ...v, paymentTerms: e.target.value })} />
          </Field>
          <Field label="Delivery terms">
            <Input value={v.deliveryTerms} maxLength={300} placeholder="e.g. Door delivery, FOR our works" onChange={(e) => setV({ ...v, deliveryTerms: e.target.value })} />
          </Field>
          <Field label="Warranty / guarantee">
            <Input value={v.warranty} maxLength={300} onChange={(e) => setV({ ...v, warranty: e.target.value })} />
          </Field>
          <Field label="Notes" className="sm:col-span-2 lg:col-span-3">
            <Textarea value={v.notes} rows={2} maxLength={2000} onChange={(e) => setV({ ...v, notes: e.target.value })} />
          </Field>
        </div>
      </Card>

      <Card title="Quoted rates">
        {submitted && errors.lines && <div className="mb-3"><ErrorNote>{errors.lines}</ErrorNote></div>}
        <p className="mb-3 flex items-start gap-1.5 text-xs text-slate-500">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Leave the rate empty for lines the supplier did not quote. Landed cost = net rate + a share of freight and other charges (by line value). GST is shown separately as input credit.
        </p>
        <div className="space-y-3">
          {lines.map((l) => {
            const x = v.lines[l.rfqLineId];
            const p = pricedOf(l.rfqLineId);
            const moq = numOrNull(x.moq);
            return (
              <div key={l.rfqLineId} className={`rounded-lg p-3 ring-1 ${p ? "ring-indigo-200" : "ring-slate-200"}`}>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                  <div className="text-sm font-medium text-slate-800">
                    <span className="mr-1 text-xs text-slate-400">#{l.lineNo}</span>{l.label}
                    {l.specs && <span className="ml-2 text-xs font-normal text-slate-500">{l.specs}</span>}
                  </div>
                  <div className="text-xs text-slate-500">Asked: <b className="text-slate-700">{l.qty} {l.uom ?? ""}</b></div>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">Rate (₹/unit)</span>
                    <Input type="number" inputMode="decimal" min={0} step="any" value={x.rate} onChange={(e) => setLine(l.rfqLineId, { rate: e.target.value })} aria-invalid={Boolean(cellErr(l.rfqLineId, "rate"))} />
                    {cellErr(l.rfqLineId, "rate") && <span className="text-[11px] text-rose-600">{cellErr(l.rfqLineId, "rate")}</span>}
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">Discount %</span>
                    <Input type="number" inputMode="decimal" min={0} max={100} step="any" value={x.discountPct} onChange={(e) => setLine(l.rfqLineId, { discountPct: e.target.value })} aria-invalid={Boolean(cellErr(l.rfqLineId, "discountPct"))} />
                    {cellErr(l.rfqLineId, "discountPct") && <span className="text-[11px] text-rose-600">{cellErr(l.rfqLineId, "discountPct")}</span>}
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">GST %</span>
                    <Input type="number" inputMode="decimal" min={0} max={100} step="any" value={x.gstRate} placeholder={String(l.defaultGst)} onChange={(e) => setLine(l.rfqLineId, { gstRate: e.target.value })} aria-invalid={Boolean(cellErr(l.rfqLineId, "gstRate"))} />
                    {cellErr(l.rfqLineId, "gstRate") && <span className="text-[11px] text-rose-600">{cellErr(l.rfqLineId, "gstRate")}</span>}
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">Quoted qty</span>
                    <Input type="number" inputMode="decimal" min={0} step="any" value={x.qty} placeholder={String(l.qty)} onChange={(e) => setLine(l.rfqLineId, { qty: e.target.value })} aria-invalid={Boolean(cellErr(l.rfqLineId, "qty"))} />
                    {cellErr(l.rfqLineId, "qty") && <span className="text-[11px] text-rose-600">{cellErr(l.rfqLineId, "qty")}</span>}
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">Lead time (days)</span>
                    <Input type="number" inputMode="numeric" min={0} step={1} value={x.leadTimeDays} placeholder={v.deliveryDays || ""} onChange={(e) => setLine(l.rfqLineId, { leadTimeDays: e.target.value })} aria-invalid={Boolean(cellErr(l.rfqLineId, "leadTimeDays"))} />
                    {cellErr(l.rfqLineId, "leadTimeDays") && <span className="text-[11px] text-rose-600">{cellErr(l.rfqLineId, "leadTimeDays")}</span>}
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">MOQ</span>
                    <Input type="number" inputMode="decimal" min={0} step="any" value={x.moq} onChange={(e) => setLine(l.rfqLineId, { moq: e.target.value })} aria-invalid={Boolean(cellErr(l.rfqLineId, "moq"))} />
                    {cellErr(l.rfqLineId, "moq")
                      ? <span className="text-[11px] text-rose-600">{cellErr(l.rfqLineId, "moq")}</span>
                      : moq !== null && moq > l.qty ? <span className="text-[11px] text-amber-700">above the qty asked</span> : null}
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">Make / brand</span>
                    <Input value={x.make} maxLength={120} onChange={(e) => setLine(l.rfqLineId, { make: e.target.value })} />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-600">Remarks</span>
                    <Input value={x.remarks} maxLength={500} onChange={(e) => setLine(l.rfqLineId, { remarks: e.target.value })} />
                  </label>
                </div>
                {p && (
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 rounded-md bg-slate-50 px-2 py-1.5 text-[11px] text-slate-600">
                    <span>Net rate <b className="tabular-nums text-slate-800">{inr(p.netRate)}</b></span>
                    <span>Freight share <b className="tabular-nums text-slate-800">{inr(p.allocated)}</b></span>
                    <span>Landed / unit <b className="tabular-nums text-indigo-700">{inr(p.landedUnit)}</b></span>
                    <span>Line value <b className="tabular-nums text-slate-800">{inr(p.amount)}</b></span>
                    <span>GST {p.gstRate}% <b className="tabular-nums text-slate-800">{inr(p.gstAmount)}</b></span>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="ml-auto mt-4 w-full max-w-sm space-y-1 rounded-lg bg-slate-50 p-3 text-sm ring-1 ring-slate-200">
          <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500"><Calculator className="h-3.5 w-3.5" /> Quote totals</div>
          <div className="flex justify-between text-slate-600"><span>Material value</span><span className="tabular-nums">{inr(priced.subtotal)}</span></div>
          <div className="flex justify-between text-slate-600"><span>Freight + other charges</span><span className="tabular-nums">{inr(priced.charges)}</span></div>
          <div className="flex justify-between font-semibold text-slate-800"><span>Landed total (excl. GST)</span><span className="tabular-nums">{inr(priced.landedTotal)}</span></div>
          <div className="flex justify-between text-slate-600"><span>{interState ? "IGST" : "CGST + SGST"} (input credit)</span><span className="tabular-nums">{inr(priced.taxAmount)}</span></div>
          <div className="flex justify-between border-t border-slate-200 pt-1 text-base font-bold text-slate-900"><span>Total incl. GST</span><span className="tabular-nums">{inr(priced.totalInclGst)}</span></div>
        </div>
      </Card>

      <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-end gap-2 rounded-lg bg-white/90 px-1 py-3 backdrop-blur">
        {serverError && <div className="mr-auto max-w-xl"><ErrorNote>{serverError}</ErrorNote></div>}
        {submitted && Object.keys(errors).length > 0 && !serverError && <span className="mr-auto text-xs text-rose-600">Fix the highlighted fields.</span>}
        <Button variant="ghost" onClick={() => router.push(quoteId ? `/rfqs/${rfqId}/quotes/${quoteId}` : `/rfqs/${rfqId}`)} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy}>
          {busy && <RefreshCcw className="h-3.5 w-3.5 animate-spin" />}
          {quoteId ? "Save revised quote" : "Record quote"}
        </Button>
      </div>
    </form>
  );
}
