"use client";
import { todayISO } from "@/lib/format";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PageHeader, Button, Input, Select, Textarea, Field } from "@/components/ui";

type Line = { description: string; qty: string; rate: string };

const empty: Line = { description: "", qty: "", rate: "" };

export function VendorBillForm({ suppliers, grns }: {
  suppliers: { id: number; name: string }[];
  grns: { id: number; number: string; partyName: string }[];
}) {
  const router = useRouter();
  const [partyId, setPartyId] = useState("");
  const [grnId, setGrnId] = useState("");
  const [date, setDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<Line[]>([{ ...empty }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const valid = lines.filter((l) => l.description.trim() && Number(l.qty) > 0 && Number(l.rate) >= 0);
  const subtotal = valid.reduce((s, l) => s + Number(l.qty) * Number(l.rate), 0);
  const gst = Math.round(subtotal * 0.18 * 100) / 100;
  const total = Math.round((subtotal + gst) * 100) / 100;

  function setLine(i: number, k: keyof Line, v: string) {
    setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, [k]: v } : l)));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!partyId) { setError("Select the supplier"); return; }
    if (!valid.length) { setError("Add at least one line with description, qty and rate"); return; }
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/vendor-bills", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          partyId: Number(partyId), grnId: grnId ? Number(grnId) : null, date, dueDate: dueDate || null, notes,
          lines: valid.map((l) => ({ description: l.description, qty: Number(l.qty), rate: Number(l.rate) })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save the bill");
      router.push(`/vendor-bills/${data.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <PageHeader title="New Vendor Bill" subtitle="Suppliers invoice you for goods or services — GST 18% is applied by default"
        actions={<Button type="button" variant="secondary" onClick={() => router.push("/vendor-bills")}>← Back</Button>} />
      <div className="rounded-lg bg-white p-5 ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Supplier" >
            <Select value={partyId} onChange={(e) => setPartyId(e.target.value)}>
              <option value="">— Select supplier —</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="Bill date">
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
          </Field>
          <Field label="Due date">
            <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </Field>
          <Field label="Link GRN (optional)">
            <Select value={grnId} onChange={(e) => setGrnId(e.target.value)}>
              <option value="">— None —</option>
              {grns.map((g) => <option key={g.id} value={g.id}>{g.number} · {g.partyName}</option>)}
            </Select>
          </Field>
        </div>
      </div>

      <div className="mt-4 overflow-x-auto rounded-lg bg-white ring-1 ring-slate-200">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Description / service</th>
              <th className="w-28 px-3 py-2 text-left">Qty</th>
              <th className="w-32 px-3 py-2 text-left">Rate</th>
              <th className="w-28 px-3 py-2 text-right">Amount</th>
              <th className="w-10" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {lines.map((l, i) => (
              <tr key={i}>
                <td className="px-3 py-2"><Input value={l.description} onChange={(e) => setLine(i, "description", e.target.value)} placeholder="CNC machining — batch 7" /></td>
                <td className="px-3 py-2"><Input type="number" min="0" step="any" value={l.qty} onChange={(e) => setLine(i, "qty", e.target.value)} /></td>
                <td className="px-3 py-2"><Input type="number" min="0" step="any" value={l.rate} onChange={(e) => setLine(i, "rate", e.target.value)} /></td>
                <td className="px-3 py-2 text-right text-sm tabular-nums text-slate-700">
                  {(Number(l.qty) * Number(l.rate)).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                </td>
                <td className="px-2">
                  <button type="button" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls))}
                    className="text-xs text-rose-500 hover:text-rose-700">✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="border-t border-slate-100 px-3 py-2">
          <button type="button" onClick={() => setLines((ls) => [...ls, { ...empty }])}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-800">+ Add line</button>
        </div>
      </div>

      <div className="mt-4 flex items-start justify-between gap-4">
        <div className="w-64">
          <Field label="Notes"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} /></Field>
        </div>
        <div className="ml-auto w-full max-w-xs space-y-1 rounded-lg bg-white p-4 text-sm ring-1 ring-slate-200">
          <div className="flex justify-between text-slate-600"><span>Subtotal</span><span className="tabular-nums">₹{subtotal.toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span></div>
          <div className="flex justify-between text-slate-600"><span>GST 18%</span><span className="tabular-nums">₹{gst.toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span></div>
          <div className="mt-1 flex justify-between border-t border-slate-100 pt-1 font-semibold text-slate-800"><span>Total</span><span className="tabular-nums">₹{total.toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span></div>
        </div>
      </div>

      <div className="mt-5 flex items-center gap-3">
        <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save Vendor Bill"}</Button>
        {error && <span className="text-xs text-rose-600">{error}</span>}
      </div>
    </form>
  );
}
