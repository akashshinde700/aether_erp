"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Pencil } from "lucide-react";
import { Button, Input, Field } from "@/components/ui";

export function BackOrderActions({ id, status, canEdit, canWrite, qtyOrdered, qtyShipped }: {
  id: number; status: string; canEdit: boolean; canWrite: boolean; qtyOrdered: number; qtyShipped: number;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [ordered, setOrdered] = useState(String(qtyOrdered));
  const [shipped, setShipped] = useState(String(qtyShipped));
  const [notes, setNotes] = useState("");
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
        body: JSON.stringify({ qtyOrdered: ordered, qtyShipped: shipped, notes }),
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

  if (status !== "OPEN" || (!canEdit && !canWrite)) return <span className="text-xs text-slate-400">—</span>;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5">
        {canEdit && (
          <button disabled={busy} onClick={() => setOpen(true)}
            className="inline-flex items-center gap-1 rounded bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100 disabled:opacity-40"
            title="Edit quantities (e.g. vendor delivered 50 of 100, then 10 more)">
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
          <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-slate-900">Edit back order</h3>
            <p className="mt-0.5 text-xs text-slate-500">Adjust the ordered/shipped figures — e.g. 100 ordered, 50 received first, then 10 more: shipped = 60, short = 40.</p>
            {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="mt-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <Field label="Qty ordered">
                  <Input type="number" step="any" value={ordered} onChange={(e) => setOrdered(e.target.value)} />
                </Field>
                <Field label="Qty shipped so far">
                  <Input type="number" step="any" value={shipped} onChange={(e) => setShipped(e.target.value)} />
                </Field>
              </div>
              <Field label="Notes (optional)">
                <Input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Partial receipt note…" />
              </Field>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button onClick={saveEdit} disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
