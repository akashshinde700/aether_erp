"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { todayISO } from "@/lib/format";
import { Button, Field } from "@/components/ui";
import { LedgerFields } from "@/components/banking/LedgerFields";
import { bankChargesOf, initialLedgerFields, ledgerPayload, type LedgerOption } from "@/lib/banking";

export type InvoiceReceiptFormProps = {
  invoice: {
    id: number;
    number: string;
    date: string;
    dueDate: string | null;
    status: string;
    partyId: number;
    partyName: string;
    total: number;
    paid: number;
    returned: number;
    credited: number;
    outstanding: number;
  };
  /** Round 6: active bank / cash ledgers to receive into. */
  ledgers?: LedgerOption[];
};

const money = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const inputCls = "w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-400";

/**
 * Round 3 · B9b (L-113): a customer receipt against one invoice — `/payments/new?invoiceId=`, the
 * invoice page's "Receive payment". The amount defaults to the outstanding balance. Round 6: more
 * than the outstanding settles the invoice and keeps the excess as a customer advance; the receipt
 * names its bank / cash ledger, cheque details and bank charges.
 */
export function InvoiceReceiptForm({ invoice, ledgers = [] }: InvoiceReceiptFormProps) {
  const router = useRouter();
  const [date, setDate] = useState(todayISO());
  const [bank, setBank] = useState(() => initialLedgerFields(ledgers));
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState(`Receipt against ${invoice.number}`);
  const [amount, setAmount] = useState(String(invoice.outstanding));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const value = Math.round(Number(amount) * 100) / 100;
  const over = Number.isFinite(value) && value > invoice.outstanding + 0.01;
  const valid = Number.isFinite(value) && value > 0;
  const allocated = over ? invoice.outstanding : value;
  const excess = over ? Math.round((value - invoice.outstanding) * 100) / 100 : 0;
  const charges = bankChargesOf(bank);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      if (!valid) throw new Error("Enter the amount received");
      const res = await fetch("/api/payments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          date, direction: "RECEIPT", partyId: invoice.partyId, ...ledgerPayload(bank), reference, notes, amount: value,
          allocations: [{ invoiceId: invoice.id, amount: allocated }],
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "The receipt could not be posted");
      router.push(`/invoices/${invoice.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Invoice" value={invoice.number} sub={`${invoice.partyName} · ${invoice.date}${invoice.dueDate ? ` · due ${invoice.dueDate}` : ""}`} href={`/invoices/${invoice.id}`} />
        <Stat label="Total" value={money(invoice.total)} sub={invoice.status.replace(/_/g, " ").toLowerCase()} />
        <Stat
          label="Received so far"
          value={money(invoice.paid)}
          sub={[invoice.returned > 0 ? `returns ${money(invoice.returned)}` : "", invoice.credited !== 0 ? `credit/debit notes ${money(invoice.credited)}` : ""].filter(Boolean).join(" · ") || "no returns or notes"}
        />
        <Stat label="Outstanding" value={money(invoice.outstanding)} sub="what this receipt can settle" />
      </div>
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Amount received (₹)">
            <input type="number" inputMode="decimal" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)}
              className={`${inputCls} ${over ? "ring-amber-400" : ""}`} />
          </Field>
          <Field label="Date">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputCls} />
          </Field>
          <LedgerFields value={bank} onChange={setBank} ledgers={ledgers} direction="RECEIPT" />
          <Field label="Reference (UTR / transaction)">
            <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} placeholder="UTR / transaction no" className={inputCls} />
          </Field>
        </div>
        <Field label="Notes" className="mt-4">
          <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} className={inputCls} />
        </Field>
        {over && <p role="status" className="mt-2 text-xs text-amber-800">More than the outstanding {money(invoice.outstanding)}: the invoice is settled and {money(excess)} is recorded as a customer advance.</p>}
        {charges > 0 && valid && <p className="mt-2 text-xs text-slate-600">Bank charges {money(charges)}: the bank ledger gets {money(Math.max(0, value - charges))}, the customer is credited {money(value)}.</p>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link href={`/payments/new?partyId=${invoice.partyId}`} className="text-sm font-medium text-indigo-700 hover:underline">
          Allocate one receipt across several invoices instead
        </Link>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => router.push(`/invoices/${invoice.id}`)}>Cancel</Button>
          <Button onClick={submit} disabled={busy || !valid}>{busy ? "Posting…" : `Post receipt of ${valid ? money(value) : "₹0.00"}`}</Button>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, sub, href }: { label: string; value: string; sub: string; href?: string }) {
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mt-1 text-lg font-semibold tabular-nums text-slate-900">
        {href ? <Link href={href} className="text-indigo-700 hover:underline">{value}</Link> : value}
      </p>
      <p className="mt-0.5 truncate text-xs text-slate-500">{sub}</p>
    </div>
  );
}
