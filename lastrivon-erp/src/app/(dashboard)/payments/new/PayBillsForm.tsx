"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { todayISO } from "@/lib/format";
import { Button, Field } from "@/components/ui";
import { LedgerFields } from "@/components/banking/LedgerFields";
import { bankChargesOf, initialLedgerFields, ledgerPayload, type LedgerOption } from "@/lib/banking";

export type OpenBill = {
  id: number;
  number: string;
  partyId: number;
  date: string;
  dueDate: string | null;
  supplierInvoiceNo: string | null;
  total: number;
  /** amountPaid: payments, advance adjustments and TDS deducted so far. */
  paid: number;
  tds: number;
  returned: number;
  outstanding: number;
};

const inr = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const r2 = (n: number) => Math.round(n * 100) / 100;
const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-400";

/**
 * Round 6 · one payment to a supplier across several open bills (`/payments/new?direction=PAYMENT`).
 * Each allocation is at most the bill's outstanding (net of TDS already deducted on it); an amount
 * paid above the allocations is recorded as a supplier advance.
 */
export function PayBillsForm({
  suppliers, bills, ledgers, initialPartyId, allowTypedNumber = false,
}: {
  suppliers: { id: number; name: string }[];
  bills: OpenBill[];
  ledgers: LedgerOption[];
  initialPartyId?: number | null;
  /** Settings → Number series allows a typed voucher number for this user (Admin / Manager). */
  allowTypedNumber?: boolean;
}) {
  const router = useRouter();
  const [partyId, setPartyId] = useState<string>(String(initialPartyId ?? bills[0]?.partyId ?? suppliers[0]?.id ?? ""));
  const [date, setDate] = useState(todayISO());
  const [bank, setBank] = useState(() => initialLedgerFields(ledgers));
  const [reference, setReference] = useState("");
  const [typedNumber, setTypedNumber] = useState("");
  const [notes, setNotes] = useState("");
  const [paidAmount, setPaidAmount] = useState("");
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const open = useMemo(() => bills.filter((b) => String(b.partyId) === partyId), [bills, partyId]);
  const allocated = r2(open.reduce((s, b) => s + (Number(amounts[b.id]) || 0), 0));
  const overAllocated = open.some((b) => (Number(amounts[b.id]) || 0) > b.outstanding + 0.01);
  const paid = paidAmount.trim() === "" ? allocated : r2(Number(paidAmount));
  const paidValid = Number.isFinite(paid) && paid >= allocated - 0.005;
  const excess = paidValid ? Math.max(0, r2(paid - allocated)) : 0;
  const charges = bankChargesOf(bank);
  const outstandingTotal = r2(open.reduce((s, b) => s + b.outstanding, 0));

  function payAll() {
    setAmounts(Object.fromEntries(open.map((b) => [b.id, String(b.outstanding)])));
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const allocations = open
        .filter((b) => Number(amounts[b.id]) > 0)
        .map((b) => ({ vendorBillId: b.id, amount: r2(Number(amounts[b.id])) }));
      if (!allocations.length) throw new Error("Allocate the payment to at least one bill");
      if (!paidValid) throw new Error(`The amount paid cannot be less than the ${inr(allocated)} allocated`);
      const res = await fetch("/api/payments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          date, direction: "PAYMENT", partyId: Number(partyId), ...ledgerPayload(bank), reference, notes, amount: paid, allocations,
          ...(typedNumber.trim() ? { number: typedNumber.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { id?: number; error?: string };
      if (!res.ok) throw new Error(data.error || "The payment could not be posted");
      router.push(data.id ? `/payments/${data.id}` : "/payments");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Supplier">
            <select value={partyId} onChange={(e) => { setPartyId(e.target.value); setAmounts({}); setPaidAmount(""); }} className={inputCls}>
              {suppliers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
          <Field label="Date">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputCls} />
          </Field>
          {allowTypedNumber && (
            <Field label="Voucher number" hint="Leave blank for the next number in the series">
              <input value={typedNumber} onChange={(e) => setTypedNumber(e.target.value.toUpperCase())} maxLength={16} placeholder="Auto"
                title="Up to 16 letters, digits, / or -" className={inputCls} />
            </Field>
          )}
          <LedgerFields value={bank} onChange={setBank} ledgers={ledgers} direction="PAYMENT" />
          <Field label="Reference (UTR / transaction)">
            <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} placeholder="UTR / transaction no" className={inputCls} />
          </Field>
          <Field label="Amount paid (₹)" hint="Blank: the total allocated. More than that is kept as a supplier advance">
            <input type="number" inputMode="decimal" min={0} step="any" value={paidAmount} placeholder={allocated ? String(allocated) : "0"}
              onChange={(e) => setPaidAmount(e.target.value)} aria-invalid={!paidValid}
              className={`${inputCls} ${paidValid ? "" : "ring-rose-400"}`} />
          </Field>
        </div>
        <Field label="Notes" className="mt-4">
          <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} placeholder="Payment against several bills" className={inputCls} />
        </Field>
      </div>

      <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <span className="text-sm font-semibold text-slate-800">Open bills — allocate · {inr(outstandingTotal)} outstanding</span>
          {open.length > 0 && (
            <button type="button" onClick={payAll} className="rounded-md bg-white px-2 py-1 text-xs font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-50">
              Pay all in full
            </button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-100 text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2">Bill</th>
                <th className="px-4 py-2">Date · due</th>
                <th className="px-4 py-2 text-right">Total</th>
                <th className="px-4 py-2 text-right">Paid</th>
                <th className="px-4 py-2 text-right">TDS</th>
                <th className="px-4 py-2 text-right">Outstanding</th>
                <th className="px-4 py-2 text-right">Allocate (₹)</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {open.length === 0 && <tr><td colSpan={8} className="px-4 py-8 text-center text-slate-400">No open bills for this supplier.</td></tr>}
              {open.map((b) => {
                const alloc = Number(amounts[b.id]) || 0;
                const over = alloc > b.outstanding + 0.01;
                return (
                  <tr key={b.id} className="hover:bg-slate-50/60">
                    <td className="px-4 py-2.5">
                      <Link href={`/vendor-bills/${b.id}`} className="font-medium text-indigo-700 hover:underline">{b.number}</Link>
                      {b.supplierInvoiceNo && <div className="text-[11px] text-slate-400">Supplier inv. {b.supplierInvoiceNo}</div>}
                    </td>
                    <td className="px-4 py-2.5 text-slate-500">{b.date}{b.dueDate ? ` · ${b.dueDate}` : ""}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{inr(b.total)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">
                      {inr(b.paid)}{b.returned > 0 && <div className="text-[10px] text-slate-400">returned {inr(b.returned)}</div>}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-500">{b.tds > 0 ? inr(b.tds) : "-"}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums font-semibold">{inr(b.outstanding)}</td>
                    <td className="px-4 py-2.5 text-right">
                      <input type="number" step="any" min={0} value={amounts[b.id] ?? ""} placeholder="0" aria-label={`Allocate to ${b.number}`}
                        onChange={(e) => setAmounts((a) => ({ ...a, [b.id]: e.target.value }))} aria-invalid={over}
                        className={`w-32 rounded-md border-0 px-2 py-1.5 text-right text-sm ring-1 ring-inset ${over ? "ring-rose-400" : "ring-slate-300"}`} />
                    </td>
                    <td className="px-4 py-2.5">
                      <button type="button" onClick={() => setAmounts((a) => ({ ...a, [b.id]: String(b.outstanding) }))}
                        className="rounded-md bg-white px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-50">Full</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot className="bg-slate-50 font-bold">
              <tr>
                <td className="px-4 py-3" colSpan={6}>Total allocated</td>
                <td className={`px-4 py-3 text-right tabular-nums ${overAllocated ? "text-rose-600" : ""}`}>{inr(allocated)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      {(excess > 0 || charges > 0) && (
        <div role="status" className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          {excess > 0 && <p>{inr(excess)} above the allocations is recorded as a supplier advance, to adjust against later bills.</p>}
          {charges > 0 && <p>Bank charges {inr(charges)}: the bank ledger pays out {inr(r2(paid + charges))}, the supplier is debited {inr(paid)}.</p>}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link href="/vendor-bills" className="text-sm font-medium text-indigo-700 hover:underline">Vendor bills</Link>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => router.push("/payments")}>Cancel</Button>
          <Button onClick={submit} disabled={busy || allocated <= 0 || overAllocated || !paidValid}>
            {busy ? "Posting…" : `Post payment of ${inr(paidValid ? paid : allocated)}`}
          </Button>
        </div>
      </div>
    </div>
  );
}
