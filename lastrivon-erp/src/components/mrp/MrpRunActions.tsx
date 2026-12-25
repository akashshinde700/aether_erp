"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Ban, RefreshCw } from "lucide-react";
import { Button, Textarea } from "@/components/ui";

/** Header actions of a run: re-run with the same parameters, cancel (with confirmation and an optional reason). */
export function MrpRunActions({ runId, canWrite, canCancel }: { runId: number; canWrite: boolean; canCancel: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    if (!window.confirm("Cancel this MRP run? Requisitions and jobcards already created from it are kept; the plan can no longer be converted.")) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/mrp-runs/${runId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reason.trim() || null }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(json.error ?? "The run could not be cancelled");
        return;
      }
      setOpen(false);
      router.refresh();
    } catch {
      setError("Network error — the run was not cancelled");
    } finally {
      setBusy(false);
    }
  }

  if (!canWrite) return null;
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap gap-2">
        <Link
          href={`/mrp/new?from=${runId}`}
          className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"
        >
          <RefreshCw className="h-4 w-4" aria-hidden /> Re-run
        </Link>
        {canCancel && (
          <Button variant="secondary" onClick={() => setOpen((v) => !v)} disabled={busy}>
            <Ban className="h-4 w-4" aria-hidden /> Cancel run
          </Button>
        )}
      </div>
      {open && canCancel && (
        <div className="w-full max-w-md rounded-lg bg-white p-3 shadow-sm ring-1 ring-slate-200">
          <Textarea rows={2} maxLength={300} placeholder="Reason (optional)" aria-label="Reason for cancelling" value={reason} onChange={(e) => setReason(e.target.value)} />
          {error && <p role="alert" className="mt-2 text-xs text-rose-600">{error}</p>}
          <div className="mt-2 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Keep run</Button>
            <Button size="sm" variant="danger" onClick={cancel} disabled={busy}>{busy ? "Cancelling…" : "Cancel run"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
