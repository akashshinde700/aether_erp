"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Field } from "@/components/ui";
import { lineAmount } from "@/lib/salesPricing";

export type DispatchInvoiceFormLine = {
  dispatchLineId: number;
  itemId: number;
  itemCode: string;
  description: string;
  uom: string;
  /** The default (and the most this form offers): unbilled, capped by the sales order. */
  qty: number;
  rate: number;
  gstRate: number;
  /** Round 6: line discount % (the sales order line's, else 0). */
  discountPct: number;
  shipped: number;
  invoiced: number;
  onDrafts: number;
};

export type DispatchInvoiceFormProps = {
  dispatchId: number;
  dispatchNumber: string;
  partyId: number;
  partyName: string;
  salesOrderId: number | null;
  transactionId: number | null;
  jobcardId: number | null;
  defaultDate: string;
  defaultNotes: string;
  lines: DispatchInvoiceFormLine[];
};

const money = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-400";

/**
 * Round 3 · B9b: a sales invoice raised from a dispatch challan. Every line is tied to its challan
 * line (dispatchLineId), so the server caps it at what the challan shipped and has not billed yet.
 * Saves a DRAFT invoice; the invoice page issues it.
 */
export function DispatchInvoiceForm(props: DispatchInvoiceFormProps) {
  const router = useRouter();
  const [date, setDate] = useState(props.defaultDate);
  const [dueDate, setDueDate] = useState("");
  const [customerPoNo, setCustomerPoNo] = useState("");
  const [notes, setNotes] = useState(props.defaultNotes);
  const [qty, setQty] = useState<Record<number, string>>(() => Object.fromEntries(props.lines.map((l) => [l.dispatchLineId, String(l.qty)])));
  const [rate, setRate] = useState<Record<number, string>>(() => Object.fromEntries(props.lines.map((l) => [l.dispatchLineId, String(l.rate)])));
  const [disc, setDisc] = useState<Record<number, string>>(() => Object.fromEntries(props.lines.map((l) => [l.dispatchLineId, l.discountPct ? String(l.discountPct) : ""])));
  // Round 6: blank header discount / freight / packing = the sales order's share (server rule).
  const [discount, setDiscount] = useState("");
  const [freight, setFreight] = useState("");
  const [packing, setPacking] = useState("");
  const [roundToNearest, setRoundToNearest] = useState(false);
  const [credit, setCredit] = useState<{ message: string; canOverride: boolean } | null>(null);
  const [creditReason, setCreditReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const rows = useMemo(() => props.lines.map((l) => {
    const q = Number(qty[l.dispatchLineId]);
    const r = Number(rate[l.dispatchLineId]);
    const qOk = qty[l.dispatchLineId] === "" || (Number.isFinite(q) && q >= 0 && q <= l.qty + 0.0005);
    const rOk = Number.isFinite(r) && r >= 0;
    const rawD = disc[l.dispatchLineId] ?? "";
    const d = rawD === "" ? 0 : Number(rawD);
    const dOk = Number.isFinite(d) && d >= 0 && d <= 100;
    const amount = qOk && rOk && dOk && q > 0 ? lineAmount(q, r, d) : 0;
    return { l, q: Number.isFinite(q) ? q : 0, r, d, qOk, rOk, dOk, amount, gst: r2(amount * l.gstRate / 100) };
  }), [props.lines, qty, rate, disc]);
  const taxable = r2(rows.reduce((s, x) => s + x.amount, 0));
  const gst = r2(rows.reduce((s, x) => s + x.gst, 0));
  const invalid = rows.some((x) => !x.qOk || !x.rOk || !x.dOk);
  const billing = rows.filter((x) => x.q > 0 && x.qOk && x.rOk && x.dOk);

  async function submit(withOverride = false) {
    setBusy(true);
    setError("");
    if (!withOverride) setCredit(null);
    try {
      if (!date) throw new Error("Enter the invoice date");
      if (!billing.length) throw new Error("Bill at least one line");
      const res = await fetch("/api/invoices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          partyId: props.partyId,
          date,
          dueDate: dueDate || undefined,
          customerPoNo: customerPoNo || undefined,
          notes,
          dispatchId: props.dispatchId,
          ...(props.salesOrderId ? { salesOrderId: props.salesOrderId } : {}),
          ...(props.transactionId && props.jobcardId ? { transactionId: props.transactionId, jobcardId: props.jobcardId } : {}),
          ...(discount.trim() ? { discount } : {}),
          ...(freight.trim() ? { freight } : {}),
          ...(packing.trim() ? { packing } : {}),
          ...(roundToNearest ? { roundToNearest: true } : {}),
          ...(withOverride ? { creditOverrideReason: creditReason.trim() } : {}),
          lines: billing.map((x) => ({
            itemId: x.l.itemId, description: x.l.description, qty: r3(x.q), rate: r2(x.r), gstRate: x.l.gstRate, discountPct: x.d, dispatchLineId: x.l.dispatchLineId,
          })),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { id?: number; error?: string; code?: string; canOverride?: boolean };
      if (res.status === 409 && data.code === "CREDIT_LIMIT") {
        setCredit({ message: data.error ?? "Credit limit exceeded", canOverride: Boolean(data.canOverride) });
        setBusy(false);
        return;
      }
      if (!res.ok || !data.id) throw new Error(data.error || "The invoice could not be saved");
      router.push(`/invoices/${data.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {credit && (
        <div role="alert" className="space-y-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          <p>{credit.message}</p>
          {credit.canOverride && (
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Credit override reason" className="min-w-64 flex-1">
                <input value={creditReason} onChange={(e) => setCreditReason(e.target.value)} maxLength={500} className={inputCls} />
              </Field>
              <Button onClick={() => submit(true)} disabled={busy || creditReason.trim().length < 3}>Save with credit override</Button>
            </div>
          )}
        </div>
      )}
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Customer (bill to)">
            <p className="py-2 text-sm font-medium text-slate-800">{props.partyName}</p>
          </Field>
          <Field label="Invoice date">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputCls} required />
          </Field>
          <Field label="Due date" hint="Blank = the customer's credit days">
            <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className={inputCls} />
          </Field>
          <Field label="Customer PO no." hint="Blank = the sales order's customer PO">
            <input value={customerPoNo} onChange={(e) => setCustomerPoNo(e.target.value)} maxLength={60} className={inputCls} />
          </Field>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Discount (₹)" hint={props.salesOrderId ? "Blank = the order's discount share" : "Spread over the lines before GST"}>
            <input type="number" inputMode="decimal" min={0} step="any" value={discount} onChange={(e) => setDiscount(e.target.value)} className={inputCls} />
          </Field>
          <Field label="Freight (₹)" hint={props.salesOrderId ? "Blank = the order's, on its first invoice" : "GST at 18%"}>
            <input type="number" inputMode="decimal" min={0} step="any" value={freight} onChange={(e) => setFreight(e.target.value)} className={inputCls} />
          </Field>
          <Field label="Packing (₹)" hint={props.salesOrderId ? "Blank = the order's, on its first invoice" : "GST at 18%"}>
            <input type="number" inputMode="decimal" min={0} step="any" value={packing} onChange={(e) => setPacking(e.target.value)} className={inputCls} />
          </Field>
          <div className="flex items-end">
            <label className="flex items-center gap-2 py-2 text-sm text-slate-700">
              <input type="checkbox" checked={roundToNearest} onChange={(e) => setRoundToNearest(e.target.checked)} />
              Round to nearest ₹
            </label>
          </div>
        </div>
        <Field label="Notes" className="mt-4">
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={2000} className={inputCls} />
        </Field>
      </div>

      <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          Lines shipped on <Link href={`/dispatch/${props.dispatchId}`} className="text-indigo-700 hover:underline">{props.dispatchNumber}</Link>
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-100 text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2">Item</th>
                <th className="px-4 py-2 text-right">Shipped</th>
                <th className="px-4 py-2 text-right">Invoiced</th>
                <th className="px-4 py-2 text-right">Bill now</th>
                <th className="px-4 py-2 text-right">Rate (₹)</th>
                <th className="px-4 py-2 text-right">Disc %</th>
                <th className="px-4 py-2 text-right">GST %</th>
                <th className="px-4 py-2 text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {rows.map(({ l, qOk, rOk, dOk, amount }) => (
                <tr key={l.dispatchLineId}>
                  <td className="px-4 py-2.5">
                    <div className="font-medium text-slate-800">{l.itemCode}</div>
                    <div className="text-xs text-slate-500">{l.description}</div>
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-600">{l.shipped} {l.uom}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-600">
                    {l.invoiced}
                    {l.onDrafts > 0 && <div className="text-[11px] text-amber-700">{l.onDrafts} on drafts</div>}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <input type="number" inputMode="decimal" min={0} max={l.qty} step="any" aria-label={`Quantity to bill for ${l.itemCode}`}
                      value={qty[l.dispatchLineId] ?? ""} onChange={(e) => setQty((s) => ({ ...s, [l.dispatchLineId]: e.target.value }))}
                      className={`w-24 rounded-md border-0 px-2 py-1.5 text-right text-sm ring-1 ring-inset ${qOk ? "ring-slate-300" : "ring-rose-400"}`} />
                    <div className="mt-0.5 text-[11px] text-slate-400">up to {l.qty}</div>
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <input type="number" inputMode="decimal" min={0} step="any" aria-label={`Rate for ${l.itemCode}`}
                      value={rate[l.dispatchLineId] ?? ""} onChange={(e) => setRate((s) => ({ ...s, [l.dispatchLineId]: e.target.value }))}
                      className={`w-28 rounded-md border-0 px-2 py-1.5 text-right text-sm ring-1 ring-inset ${rOk ? "ring-slate-300" : "ring-rose-400"}`} />
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <input type="number" inputMode="decimal" min={0} max={100} step="any" aria-label={`Discount % for ${l.itemCode}`}
                      value={disc[l.dispatchLineId] ?? ""} onChange={(e) => setDisc((s) => ({ ...s, [l.dispatchLineId]: e.target.value }))}
                      className={`w-20 rounded-md border-0 px-2 py-1.5 text-right text-sm ring-1 ring-inset ${dOk ? "ring-slate-300" : "ring-rose-400"}`} />
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-600">{l.gstRate}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums font-medium">{money(amount)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-slate-50 text-sm">
              <tr>
                <td className="px-4 py-2" colSpan={7}>Goods value (after line discounts)</td>
                <td className="px-4 py-2 text-right tabular-nums font-semibold">{money(taxable)}</td>
              </tr>
              <tr>
                <td className="px-4 py-2 text-slate-500" colSpan={7}>GST (worked out on save from the place of supply; header discount, freight and packing are added on save)</td>
                <td className="px-4 py-2 text-right tabular-nums text-slate-600">{money(gst)}</td>
              </tr>
              <tr className="font-bold">
                <td className="px-4 py-2" colSpan={7}>Estimated total</td>
                <td className="px-4 py-2 text-right tabular-nums">{money(r2(taxable + gst))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" onClick={() => router.push(`/dispatch/${props.dispatchId}`)}>Cancel</Button>
        <Button onClick={() => submit()} disabled={busy || invalid || !billing.length}>
          {busy ? "Saving…" : "Save draft invoice"}
        </Button>
      </div>
    </div>
  );
}
