"use client";
import { todayISO } from "@/lib/format";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field } from "./ui";
import Link from "next/link";

export type OutInv = {
  id: number; number: string; party: string; partyId: number;
  total: number; paid: number; returned: number;
  /** Net invoice-linked credit notes minus debit notes. */
  credited?: number;
};

const outstandingFor = (invoice: OutInv) => Math.max(0, +(invoice.total - invoice.paid - invoice.returned - (invoice.credited ?? 0)).toFixed(2));

/** ERPNext Payment Entry: one receipt spread across many invoices with
 *  per-invoice allocated amounts and live outstanding maths. */
export function PaymentAllocForm({ invoices, parties }: { invoices: OutInv[]; parties: { id: number; name: string }[] }) {
  const router = useRouter();
  const [partyId, setPartyId] = useState<string>(String(invoices[0]?.partyId ?? parties[0]?.id ?? ""));
  const [date, setDate] = useState(todayISO());
  const [mode, setMode] = useState("BANK");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const open = useMemo(() => invoices.filter((i) => String(i.partyId) === partyId), [invoices, partyId]);
  const total = open.reduce((s, i) => s + (Number(amounts[i.id]) || 0), 0);

  function setFull(i: OutInv) {
    setAmounts((a) => ({ ...a, [i.id]: String(outstandingFor(i)) }));
  }

  async function submit() {
    setBusy(true); setError("");
    try {
      const allocations = open
        .filter((i) => Number(amounts[i.id]) > 0)
        .map((i) => ({ invoiceId: i.id, amount: Number(amounts[i.id]) }));
      if (!allocations.length) throw new Error("Allocate at least one invoice");
      const res = await fetch("/api/payments", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ date, direction: "RECEIPT", partyId: Number(partyId), mode, reference, notes, amount: total, allocations }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Payment failed");
      router.push("/payments");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Customer">
            <select value={partyId} onChange={(e) => { setPartyId(e.target.value); setAmounts({}); }}
              className="w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300">
              {parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
          <Field label="Date">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)}
              className="w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300" />
          </Field>
          <Field label="Mode">
            <select value={mode} onChange={(e) => setMode(e.target.value)}
              className="w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300">
              {["BANK", "UPI", "CASH", "CHEQUE"].map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </Field>
          <Field label="Reference (UTR / cheque)">
            <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="UTR / cheque no"
              className="w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300" />
          </Field>
        </div>
        <Field label="Notes">
          <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Combined receipt for multiple invoices"
            className="mt-3 w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300" />
        </Field>
      </div>

      <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Outstanding invoices — allocate</div>
        <table className="min-w-full divide-y divide-slate-100 text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2">Invoice</th>
              <th className="px-4 py-2 text-right">Total</th>
              <th className="px-4 py-2 text-right">Paid</th>
              <th className="px-4 py-2 text-right">Outstanding</th>
              <th className="px-4 py-2 text-right">Allocate (₹)</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {open.length === 0 && <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-400">No outstanding invoices for this customer.</td></tr>}
            {open.map((i) => {
              const outstanding = outstandingFor(i);
              const alloc = Number(amounts[i.id]) || 0;
              return (
                <tr key={i.id} className="hover:bg-slate-50/60">
                  <td className="px-4 py-2.5"><Link href={`/invoices/${i.id}`} className="font-medium text-indigo-700 hover:underline">{i.number}</Link></td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">₹{i.total.toLocaleString("en-IN")}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">₹{i.paid.toLocaleString("en-IN")}{i.returned > 0 && <div className="text-[10px] text-slate-400">returned ₹{i.returned.toLocaleString("en-IN")}</div>}{(i.credited ?? 0) !== 0 && <div className="text-[10px] text-slate-400">credit/debit notes ₹{(i.credited ?? 0).toLocaleString("en-IN")}</div>}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums font-semibold">₹{outstanding.toLocaleString("en-IN")}</td>
                  <td className="px-4 py-2.5 text-right">
                    <input type="number" step="any" value={amounts[i.id] ?? ""} placeholder="0"
                      onChange={(e) => setAmounts((a) => ({ ...a, [i.id]: e.target.value }))}
                      className={`w-32 rounded-md border-0 text-right px-2 py-1.5 text-sm ring-1 ring-inset ${alloc > outstanding + 0.01 ? "ring-rose-400" : "ring-slate-300"}`} />
                  </td>
                  <td className="px-4 py-2.5">
                    <button onClick={() => setFull(i)} className="rounded-md bg-white px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-50">Full</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot className="bg-slate-50 font-bold">
            <tr>
              <td className="px-4 py-3" colSpan={4}>Total allocated</td>
              <td className={`px-4 py-3 text-right tabular-nums ${open.some((i) => (Number(amounts[i.id]) || 0) > outstandingFor(i) + 0.01) ? "text-rose-600" : ""}`}>
                ₹{total.toLocaleString("en-IN")}
              </td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => router.push("/payments")}>Cancel</Button>
        <Button onClick={submit} disabled={busy || total <= 0 || open.some((i) => (Number(amounts[i.id]) || 0) > outstandingFor(i) + 0.01)}>
          {busy ? "Posting…" : `Post receipt of ₹${total.toLocaleString("en-IN")}`}
        </Button>
      </div>
    </div>
  );
}
