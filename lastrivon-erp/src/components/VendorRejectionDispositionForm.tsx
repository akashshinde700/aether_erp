"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, Select, Textarea } from "./ui";
import { todayISO } from "@/lib/format";

export function VendorRejectionDispositionForm({ rejectionId, number, remaining, readOnly = false }: { rejectionId: number; number: string; remaining: number; readOnly?: boolean }) {
  const router = useRouter();
  const [type, setType] = useState("REWORK");
  const [qty, setQty] = useState(String(remaining));
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(todayISO());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  if (readOnly) return null;
  // The refresh after the last disposition brings remaining to 0: keep its confirmation, drop the form.
  if (remaining <= 0) return message ? <p className="text-xs text-emerald-700">{message}</p> : null;

  async function dispose() {
    setBusy(true); setError(""); setMessage("");
    try {
      const res = await fetch(`/api/vendor-rejections/${rejectionId}/dispose`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type, qty, reason, date }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Disposition failed");
      setMessage(type === "REWORK" ? `Linked rework order ${data.reworkWorkOrderNumber ?? "#" + data.reworkWorkOrderId} created and marked sent to the supplier (no stock issued); it comes back through the supplier's delivery and a GRN.` : type === "RETURN" ? "Return challan recorded in quarantine history; no available-stock movement posted." : "Scrap disposition recorded; no available-stock movement posted.");
      setReason(""); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  return (
    <details className="rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
      <summary className="cursor-pointer text-xs font-semibold text-indigo-700">Dispose {number} · {remaining} unresolved</summary>
      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        <Field label="Disposition"><Select value={type} onChange={(event) => setType(event.target.value)}><option value="REWORK">REWORK — create linked VWO</option><option value="RETURN">RETURN — quarantine challan</option><option value="SCRAP">SCRAP — record only</option></Select></Field>
        <Field label="Quantity"><Input type="number" min="0.001" max={remaining} step="any" value={qty} onChange={(event) => setQty(event.target.value)} /></Field>
        <Field label="Date"><Input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field>
        <Field label="Reason *" className="sm:col-span-3"><Textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Defect, decision and reason" /></Field>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2"><Button size="sm" disabled={busy || !reason.trim()} onClick={dispose}>{busy ? "Saving…" : "Save disposition"}</Button>{error && <span className="text-xs text-rose-600">{error}</span>}{message && <span className="text-xs text-emerald-700">{message}</span>}</div>
    </details>
  );
}
