"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle } from "lucide-react";
import { Button, Field, Input, Select } from "../ui";
import { fmtDate, fmtMoney } from "@/lib/format";
import { ADVANCE_MODES, CASH_RECEIPT_LIMIT, type AdvanceMode } from "@/lib/advances";
import { Modal, Note } from "./Modal";
import { errorText, parseAmount, sendJson } from "./api";

export type RefundAdvance = {
  id: number; number: string; direction: "RECEIVED" | "PAID"; balance: number; date: string; party: string; tdsAmount: number;
  /** What can be refunded now (supplier advance: the balance less its TDS part); default the balance. */
  refundable?: number;
};

/**
 * Refund the unadjusted balance: paid back to the customer (Dr 2150 / Cr Cash-Bank, a PAYMENT document)
 * or received back from the supplier (Dr Cash-Bank / Cr 1150, a RECEIPT document).
 */
export function RefundDialog({ advance, today, onClose }: { advance: RefundAdvance; today: string; onClose: () => void }) {
  const router = useRouter();
  const customer = advance.direction === "RECEIVED";
  const cap = Math.min(advance.balance, advance.refundable ?? advance.balance);
  const tdsCapped = !customer && advance.tdsAmount > 0 && cap < advance.balance - 0.005;
  const [amount, setAmount] = useState(String(cap));
  const [date, setDate] = useState(today);
  const [mode, setMode] = useState<AdvanceMode>("BANK");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState("");

  const value = parseAmount(amount);
  const minDate = advance.date.slice(0, 10);
  const errors: Record<string, string> = {};
  if (Number.isNaN(value) || !(value > 0)) errors.amount = "Enter an amount more than zero";
  else if (value > cap + 0.005) {
    errors.amount = tdsCapped
      ? `Only the cash part (${fmtMoney(cap)}) can be refunded — cancel the TDS deduction to reverse the rest`
      : `At most ${fmtMoney(cap)} (the unadjusted balance)`;
  }
  if (!date) errors.date = "Enter the refund date";
  else if (date > today) errors.date = "The refund date cannot be in the future";
  else if (date < minDate) errors.date = `Not before the advance date (${fmtDate(minDate)})`;
  if (mode === "CHEQUE" && !reference.trim()) errors.reference = "Enter the cheque number";
  if (!customer && mode === "CASH" && value >= CASH_RECEIPT_LIMIT) errors.mode = `Cash receipts of ${fmtMoney(CASH_RECEIPT_LIMIT)} or more in a day are not allowed (section 269ST)`;
  const show = (k: string) => (touched ? errors[k] : undefined);
  const liquidity = mode === "CASH" ? "Cash in Hand (1005)" : "Bank (1200)";

  async function submit() {
    setTouched(true);
    setError("");
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      await sendJson(`/api/advances/${advance.id}/refund`, { amount: value, date, mode, reference, notes });
      onClose();
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not record the refund"));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      busy={busy}
      onClose={onClose}
      title={customer ? `Refund ${advance.number} to the customer` : `Refund of ${advance.number} received from the supplier`}
      subtitle={`${advance.party} · ${fmtMoney(advance.balance)} unadjusted${tdsCapped ? ` · ${fmtMoney(cap)} refundable` : ""}`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Close</Button>
          <Button variant="danger" onClick={submit} disabled={busy || (touched && Object.keys(errors).length > 0)}>
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {customer ? "Record refund paid" : "Record refund received"}
          </Button>
        </>
      )}
    >
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate>
        <Field label="Amount (₹) *">
          <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className="tabular-nums" aria-invalid={Boolean(show("amount")) || undefined} data-autofocus />
          {show("amount") && <span className="mt-1 block text-xs text-rose-600">{show("amount")}</span>}
        </Field>
        <Field label="Date *">
          <Input type="date" value={date} min={minDate} max={today} onChange={(e) => setDate(e.target.value)} aria-invalid={Boolean(show("date")) || undefined} />
          {show("date") && <span className="mt-1 block text-xs text-rose-600">{show("date")}</span>}
        </Field>
        <Field label="Mode *">
          <Select value={mode} onChange={(e) => setMode(e.target.value as AdvanceMode)}>
            {ADVANCE_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </Select>
          {show("mode") && <span className="mt-1 block text-xs text-rose-600">{show("mode")}</span>}
        </Field>
        <Field label={mode === "CHEQUE" ? "Cheque number *" : "UTR / reference"}>
          <Input value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} aria-invalid={Boolean(show("reference")) || undefined} />
          {show("reference") && <span className="mt-1 block text-xs text-rose-600">{show("reference")}</span>}
        </Field>
        <Field label="Notes" className="sm:col-span-2">
          <Input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} placeholder="Reason for the refund" />
        </Field>
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
      </form>
      <div className="mt-3 space-y-2">
        <Note>
          Posts {customer ? `Dr Advances from Customers (2150) · Cr ${liquidity}` : `Dr ${liquidity} · Cr Advances to Suppliers (1150)`} and creates a{" "}
          {customer ? "payment" : "receipt"} document. A refund cannot be undone here.
        </Note>
        {!customer && advance.tdsAmount > 0 && (
          <Note tone="warn">{fmtMoney(advance.tdsAmount)} of this advance is TDS withheld for the government — the supplier can refund only the cash part ({fmtMoney(cap)}).</Note>
        )}
        {error && <Note tone="error">{error}</Note>}
      </div>
    </Modal>
  );
}
