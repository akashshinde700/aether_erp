"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Pencil } from "lucide-react";
import { Button, Input, Field } from "@/components/ui";
import { fmtQty } from "@/lib/format";

/**
 * Back-order quantities are derived server-side from the sales-order lines (ordered vs dispatched);
 * the PUT endpoint rejects qty/status fields with 409. The edit dialog therefore only edits notes
 * and triggers a recalculation from the sales order.
 */
export function BackOrderActions({ id, status, canEdit, canWrite, qtyOrdered, qtyShipped, qtyShort, notes: initialNotes }: {
  id: number; status: string; canEdit: boolean; canWrite: boolean;
  qtyOrdered: number; qtyShipped: number; qtyShort: number; notes?: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState(initialNotes ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [rowError, setRowError] = useState("");

  async function act(path: string) {
    setBusy(true); setRowError("");
    try {
      const res = await fetch(`/api/back-orders/${id}/${path}`, { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setRowError(data.error || "Action failed");
        return;
      }
      router.refresh();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  async function saveEdit() {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/back-orders/${id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ notes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Save failed");
      setOpen(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  function openDialog() {
    setNotes(initialNotes ?? "");
    setError("");
    setOpen(true);
  }

  if (status !== "OPEN" || (!canEdit && !canWrite)) return <span className="text-xs text-slate-400">—</span>;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5">
        {canEdit && (
          <button disabled={busy} onClick={openDialog}
            className="inline-flex items-center gap-1 rounded bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100 disabled:opacity-40"
            title="Edit notes and recalculate quantities from the sales order">
            <Pencil className="h-3 w-3" /> Edit
          </button>
        )}
        {canWrite && (
          <>
            <button disabled={busy} onClick={() => act("fulfill")} className="rounded bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-200 hover:bg-emerald-100 disabled:opacity-40">Fulfil</button>
            <button disabled={busy} onClick={() => act("cancel")} className="rounded bg-rose-50 px-2 py-1 text-[11px] font-medium text-rose-700 ring-1 ring-rose-200 hover:bg-rose-100 disabled:opacity-40">Cancel</button>
          </>
        )}
      </div>
      {rowError && <span className="text-[11px] text-rose-600">{rowError}</span>}

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby={`bo-edit-${id}`} className="w-full max-w-md rounded-xl bg-white p-5 text-left shadow-2xl">
            <h3 id={`bo-edit-${id}`} className="text-base font-semibold text-slate-900">Edit back order</h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Quantities are recalculated from the sales order on save. To record a partial delivery,
              dispatch against the sales order — the shipped and short figures update automatically.
            </p>
            {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="mt-4 space-y-3">
              <dl className="grid grid-cols-3 gap-3 rounded-lg bg-slate-50 p-3 text-xs ring-1 ring-slate-200">
                <div><dt className="text-slate-500">Ordered</dt><dd className="mt-0.5 font-semibold tabular-nums text-slate-900">{fmtQty(qtyOrdered)}</dd></div>
                <div><dt className="text-slate-500">Shipped</dt><dd className="mt-0.5 font-semibold tabular-nums text-slate-900">{fmtQty(qtyShipped)}</dd></div>
                <div><dt className="text-slate-500">Short</dt><dd className="mt-0.5 font-semibold tabular-nums text-rose-700">{fmtQty(qtyShort)}</dd></div>
              </dl>
              <p className="text-[11px] text-slate-400">Read-only — recalculated from the sales order on save.</p>
              <Field label="Notes (optional)">
                <Input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Customer agreed to wait for next batch" />
              </Field>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button onClick={saveEdit} disabled={busy}>{busy ? "Saving…" : "Save notes & recalculate"}</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
