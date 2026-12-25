"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { HandCoins, LoaderCircle } from "lucide-react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { SearchSelect } from "@/components/SearchSelect";
import { fmtDate, fmtMoney } from "@/lib/format";
import { tdsAmountOf } from "@/lib/tds";

export type ReceivableInvoiceOption = {
  id: number; number: string; date: string; partyId: number; partyCode: string; partyName: string;
  taxable: number; total: number; outstanding: number; tdsAmount: number;
};
export type ReceivableSectionOption = { code: string; name: string; rate: number };

/** Record TDS a customer deducted on one of our invoices (settles the invoice like a receipt). */
export function ReceivableForm({ invoices, sections, today, defaultInvoiceId }: {
  invoices: ReceivableInvoiceOption[];
  sections: ReceivableSectionOption[];
  today: string;
  defaultInvoiceId?: number | null;
}) {
  const router = useRouter();
  const [invoiceId, setInvoiceId] = useState(defaultInvoiceId && invoices.some((i) => i.id === defaultInvoiceId) ? String(defaultInvoiceId) : "");
  const [sectionCode, setSectionCode] = useState(sections.find((s) => s.code === "194Q")?.code ?? sections[0]?.code ?? "");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today);
  const [certificateStatus, setCertificateStatus] = useState<"PENDING" | "RECEIVED">("PENDING");
  const [certificateNo, setCertificateNo] = useState("");
  const [certificateDate, setCertificateDate] = useState("");
  const [notes, setNotes] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const options = useMemo(() => invoices.map((i) => ({
    value: i.id,
    label: `${i.number} · ${i.partyName}`,
    sub: `Outstanding ${fmtMoney(i.outstanding)}`,
    keywords: `${i.partyCode} ${i.number}`,
  })), [invoices]);
  const inv = invoices.find((i) => String(i.id) === invoiceId) ?? null;
  const section = sections.find((s) => s.code === sectionCode) ?? null;
  const suggested = inv && section ? tdsAmountOf(inv.taxable, section.rate) : 0;
  const value = Number(amount || 0);

  function check(): string {
    if (!inv) return "Choose the invoice";
    if (!section) return "Choose the section";
    if (!(value > 0)) return "Enter the TDS amount";
    if (value > inv.outstanding + 0.01) return `TDS cannot be more than the invoice outstanding ${fmtMoney(inv.outstanding)}`;
    if (!date || date > today) return "Enter a date up to today";
    if (date < inv.date) return `The date cannot be before the invoice date ${fmtDate(inv.date)}`;
    if (certificateStatus === "RECEIVED" && !certificateNo.trim()) return "Enter the Form 16A certificate number";
    if (certificateDate && certificateDate > today) return "The certificate date cannot be in the future";
    if (certificateDate && certificateDate < date) return "The certificate date cannot be before the date of deduction";
    return "";
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/tds/receivables", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ invoiceId, sectionCode, amount: value, date, certificateStatus, certificateNo, certificateDate, notes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record the TDS");
      setConfirm(false);
      setInvoiceId(""); setAmount(""); setCertificateNo(""); setCertificateDate(""); setCertificateStatus("PENDING"); setNotes("");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not record the TDS");
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Invoice" className="sm:col-span-2">
          <SearchSelect
            value={invoiceId}
            onChange={(v) => { setInvoiceId(v); setError(""); }}
            options={options}
            placeholder="Search open invoices…"
            label="Invoice"
            emptyText="No open invoice matches"
          />
        </Field>
        <Field label="Section">
          <Select value={sectionCode} onChange={(e) => setSectionCode(e.target.value)}>
            {sections.map((s) => <option key={s.code} value={s.code}>{s.code} · {s.name} ({s.rate}%)</option>)}
          </Select>
        </Field>
        <Field label="Date of deduction" hint="As in the customer's payment advice / Form 26AS">
          <Input type="date" value={date} max={today} min={inv?.date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="TDS amount (₹)" hint={inv && section ? `${section.rate}% of taxable ${fmtMoney(inv.taxable)} = ${fmtMoney(suggested)}` : undefined}>
          <div className="flex gap-2">
            <Input type="number" step="any" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} />
            {suggested > 0 && (
              <Button size="sm" variant="secondary" onClick={() => setAmount(String(suggested))} title="Use the suggested amount">Use</Button>
            )}
          </div>
        </Field>
        <Field label="Form 16A">
          <Select value={certificateStatus} onChange={(e) => setCertificateStatus(e.target.value === "RECEIVED" ? "RECEIVED" : "PENDING")}>
            <option value="PENDING">Pending</option>
            <option value="RECEIVED">Received</option>
          </Select>
        </Field>
        <Field label="Certificate no.">
          <Input value={certificateNo} maxLength={40} onChange={(e) => setCertificateNo(e.target.value)} />
        </Field>
        <Field label="Certificate date" hint={certificateStatus === "RECEIVED" ? "Empty = received today" : undefined}>
          <Input type="date" value={certificateDate} min={date || undefined} max={today} onChange={(e) => setCertificateDate(e.target.value)} />
        </Field>
        <Field label="Notes" className="sm:col-span-2 lg:col-span-4">
          <Textarea value={notes} rows={2} maxLength={500} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-slate-500">
          {inv ? `Invoice ${inv.number} dated ${fmtDate(inv.date)} · total ${fmtMoney(inv.total)} · outstanding ${fmtMoney(inv.outstanding)}${inv.tdsAmount ? ` · TDS so far ${fmtMoney(inv.tdsAmount)}` : ""}` : "Pick an open invoice of the customer that deducted the TDS."}
        </span>
        <Button onClick={() => { const e = check(); setError(e); if (!e) setConfirm(true); }}>
          <HandCoins className="h-4 w-4" aria-hidden="true" /> Record TDS receivable
        </Button>
      </div>
      {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}

      {confirm && inv && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && !busy && setConfirm(false)}>
          <div role="dialog" aria-modal="true" aria-label="Confirm TDS receivable" className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="mb-3 text-base font-semibold text-slate-900">Record TDS of {fmtMoney(value)}?</h3>
            <ul className="space-y-1.5 text-sm text-slate-600">
              <li>Journal on {fmtDate(date)}: Dr TDS Receivable / Cr Sundry Debtors {fmtMoney(value)}.</li>
              <li>Invoice {inv.number} outstanding goes from {fmtMoney(inv.outstanding)} to {fmtMoney(Math.max(0, inv.outstanding - value))}.</li>
              <li>{inv.partyName} · u/s {sectionCode} · Form 16A {certificateStatus === "RECEIVED" ? `received (${certificateNo})` : "pending"}.</li>
            </ul>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setConfirm(false)} disabled={busy}>Cancel</Button>
              <Button onClick={submit} disabled={busy}>
                {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Record TDS
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
