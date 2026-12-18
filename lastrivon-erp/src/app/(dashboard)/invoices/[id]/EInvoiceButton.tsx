"use client";

import { useState } from "react";

/** Download the GST INV-01 (e-invoice IRP format) JSON for an issued invoice. */
export function EInvoiceButton({ invoiceId }: { invoiceId: number }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [warn, setWarn] = useState("");

  async function download() {
    setBusy(true); setError(""); setWarn("");
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/e-invoice`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "e-invoice failed");
      if (data.warnings?.length) setWarn(data.warnings.join(" · "));
      const blob = new Blob([JSON.stringify(data.einvoice, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = `einvoice-${data.invoiceNumber}.json`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end">
      <button onClick={download} disabled={busy}
        className="rounded-md bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-700 ring-1 ring-slate-200 hover:bg-slate-200 disabled:opacity-40">
        {busy ? "Building…" : "e-Invoice JSON"}
      </button>
      {error && <span className="mt-1 max-w-xs text-right text-[10px] text-rose-600">{error}</span>}
      {warn && <span className="mt-1 max-w-xs text-right text-[10px] text-amber-600">{warn}</span>}
    </div>
  );
}
