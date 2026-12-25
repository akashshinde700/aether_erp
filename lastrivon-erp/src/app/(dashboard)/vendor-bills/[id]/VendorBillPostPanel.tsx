"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { BookCheck, ShieldAlert } from "lucide-react";
import { Button, Field, Input } from "@/components/ui";
import { ReasonDialog } from "@/components/ReasonDialog";

/**
 * Posting a draft vendor bill (POST /api/vendor-bills/:id/post).
 * - "Post to ledger" posts at once (after a confirmation). A bill saved without the supplier invoice
 *   number may receive it here; under the three-way-match policy it is required for GRN-matched bills.
 * - A 409 MATCH_VARIANCE answer lists the variances; a holder of the PO approval right may then post
 *   with an override reason (stored on the bill and in the audit trail). The server re-checks all of it.
 */
export function VendorBillPostPanel({
  billId, number, confirmText, hasInvoiceNo, invoiceRequired, canOverride, blockedMessages, billDate,
}: {
  billId: number;
  number: string;
  confirmText: string;
  /** The bill already carries the supplier invoice number. */
  hasInvoiceNo: boolean;
  /** Company policy requires it before posting (enforceThreeWayMatch and GRN-matched lines). */
  invoiceRequired: boolean;
  canOverride: boolean;
  /** Variances that block posting now (enforced match, no override on record). */
  blockedMessages: string[];
  /** yyyy-mm-dd: the supplier invoice cannot be dated after the bill. */
  billDate: string;
}) {
  const router = useRouter();
  const [invoiceNo, setInvoiceNo] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [variance, setVariance] = useState<string[]>(blockedMessages);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const invoiceMissing = invoiceRequired && !hasInvoiceNo && !invoiceNo.trim();

  function body(extra: Record<string, unknown> = {}) {
    const b: Record<string, unknown> = { ...extra };
    if (!hasInvoiceNo && invoiceNo.trim()) b.supplierInvoiceNo = invoiceNo.trim();
    if (!hasInvoiceNo && invoiceNo.trim() && invoiceDate) b.supplierInvoiceDate = invoiceDate;
    return b;
  }

  async function send(extra: Record<string, unknown> = {}) {
    const res = await fetch(`/api/vendor-bills/${billId}/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body(extra)),
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  }

  async function post() {
    if (invoiceMissing) {
      setError("Enter the supplier invoice number: company policy requires it on bills matched to goods receipts.");
      return;
    }
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    setError("");
    try {
      const { res, data } = await send();
      if (res.ok) {
        setVariance([]);
        router.refresh();
        return;
      }
      if (res.status === 409 && data.code === "MATCH_VARIANCE") {
        const msgs = Array.isArray(data.match?.messages) ? data.match.messages.map(String) : [];
        setVariance(msgs.length ? msgs : [String(data.error || "The bill does not match the PO / GRN")]);
        setError(canOverride ? "" : "Posting is blocked by the three-way match. Ask a holder of the PO approval right to override it.");
        return;
      }
      setError(data.error || "The bill could not be posted");
    } catch {
      setError("Network error: the bill was not posted");
    } finally {
      setBusy(false);
    }
  }

  async function postWithOverride(reason: string) {
    const { res, data } = await send({ matchOverrideReason: reason });
    if (!res.ok) throw new Error(data.error || "The bill could not be posted");
    setVariance([]);
    router.refresh();
  }

  return (
    <section className="mb-4 rounded-xl bg-white p-4 shadow-sm ring-1 ring-indigo-200" aria-label={`Post ${number}`}>
      <div className="flex flex-wrap items-end gap-3">
        {!hasInvoiceNo && (
          <>
            <Field label={invoiceRequired ? "Supplier invoice no (required)" : "Supplier invoice no"}>
              <Input value={invoiceNo} onChange={(e) => { setInvoiceNo(e.target.value); setError(""); }} maxLength={40}
                placeholder="As printed on the supplier's invoice" aria-invalid={invoiceMissing && Boolean(error)} />
            </Field>
            <Field label="Supplier invoice date">
              <Input type="date" value={invoiceDate} max={billDate} onChange={(e) => setInvoiceDate(e.target.value)} />
            </Field>
          </>
        )}
        <Button onClick={post} disabled={busy} title="Post the bill: clears the GRN accrual, books input GST and the creditor">
          <BookCheck className="h-4 w-4" aria-hidden="true" /> Post to ledger
        </Button>
        {variance.length > 0 && canOverride && (
          <Button variant="danger" onClick={() => setOverrideOpen(true)} disabled={busy} title="Post despite the variance, with a reason">
            <ShieldAlert className="h-4 w-4" aria-hidden="true" /> Override match and post…
          </Button>
        )}
      </div>
      {variance.length > 0 && (
        <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200" role="alert">
          <p className="font-medium">Three-way match variance beyond tolerance</p>
          <ul className="mt-1 list-disc pl-5">{variance.map((m, i) => <li key={i}>{m}</li>)}</ul>
        </div>
      )}
      {error && <p className="mt-2 text-sm text-rose-700" role="alert">{error}</p>}
      <ReasonDialog
        open={overrideOpen}
        title={`Override the three-way match on ${number}`}
        label="Override reason"
        message="The bill is posted despite the variance. The reason and your name are stored on the bill and in the audit trail."
        placeholder="e.g. Price revision agreed with the supplier on the phone, PO amendment to follow"
        confirmLabel="Override and post"
        tone="danger"
        onConfirm={postWithOverride}
        onClose={() => setOverrideOpen(false)}
      />
    </section>
  );
}
