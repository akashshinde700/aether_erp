"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { todayISO } from "@/lib/format";
import { Button, Field } from "@/components/ui";
import { LedgerFields } from "@/components/banking/LedgerFields";
import { bankChargesOf, initialLedgerFields, ledgerPayload, type LedgerOption } from "@/lib/banking";

const inr = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-400";

/**
 * Round 6 · "Record payment" on a vendor bill: amount (up to the outstanding), date, mode, bank / cash
 * ledger, cheque details, bank charges and reference — POST /api/vendor-bills/:id/pay.
 */
export function VendorBillPayForm({
  billId, billNumber, partyName, outstanding, ledgers,
}: {
  billId: number; billNumber: string; partyName: string; outstanding: number; ledgers: LedgerOption[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(String(outstanding));
  const [date, setDate] = useState(todayISO());
  const [bank, setBank] = useState(() => initialLedgerFields(ledgers));
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const value = Math.round(Number(amount) * 100) / 100;
  const over = Number.isFinite(value) && value > outstanding + 0.01;
  const valid = Number.isFinite(value) && value > 0 && !over;
  const charges = bankChargesOf(bank);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/vendor-bills/${billId}/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: value, date, ...ledgerPayload(bank), reference, notes }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "The payment could not be posted");
      setOpen(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="success" onClick={() => { setError(""); setOpen(true); }}>Record payment</Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
          <form onSubmit={submit} role="dialog" aria-modal="true" aria-label={`Pay ${billNumber}`}
            className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-slate-900">Pay {billNumber}</h3>
            <p className="mb-4 text-xs text-slate-500">{partyName} · {inr(outstanding)} outstanding. A payment voucher (Dr Creditors, Cr bank / cash ledger) is posted.</p>
            {error && <p role="alert" className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Amount (₹)">
                <input type="number" inputMode="decimal" min={0} step="any" required value={amount} onChange={(e) => setAmount(e.target.value)}
                  aria-invalid={over} className={`${inputCls} ${over ? "ring-rose-400" : ""}`} />
              </Field>
              <Field label="Date">
                <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} className={inputCls} />
              </Field>
              <LedgerFields value={bank} onChange={setBank} ledgers={ledgers} direction="PAYMENT" />
              <Field label="Reference (UTR / transaction)">
                <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} className={inputCls} />
              </Field>
              <Field label="Notes" className="sm:col-span-2">
                <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} placeholder={`Vendor bill ${billNumber}`} className={inputCls} />
              </Field>
            </div>
            {over && <p className="mt-2 text-xs text-rose-700">More than the outstanding {inr(outstanding)}: pay several bills or record a supplier advance instead.</p>}
            {charges > 0 && valid && <p className="mt-2 text-xs text-slate-600">The bank ledger pays out {inr(value + charges)} ({inr(charges)} bank charges).</p>}
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" variant="success" disabled={busy || !valid}>{busy ? "Posting…" : `Pay ${valid ? inr(value) : "₹0.00"}`}</Button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
