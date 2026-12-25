"use client";

/**
 * Round 3 · C4 salesDocsUi: the pre-dispatch inspection form (POST /api/dispatch/:id/inspection,
 * QC_SIGNOFF). Every line: accepted + rejected = the challan quantity, a reason when anything is
 * rejected. Rejecting everything cancels the challan (the server says so in its answer).
 */
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ClipboardCheck, RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui";

export type InspectionLine = { id: number; itemCode: string; itemName: string; uom: string; qty: number };

type Row = { accepted: string; rejected: string; notes: string };

const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

export function InspectionForm({ dispatchId, number, lines }: { dispatchId: number; number: string; lines: InspectionLine[] }) {
  const router = useRouter();
  const [rows, setRows] = useState<Record<number, Row>>(() =>
    Object.fromEntries(lines.map((l) => [l.id, { accepted: String(l.qty), rejected: "0", notes: "" }])),
  );
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const problems = useMemo(() => {
    const out: Record<number, string> = {};
    for (const l of lines) {
      const row = rows[l.id];
      const a = Number(row?.accepted);
      const r = Number(row?.rejected);
      if (!Number.isFinite(a) || !Number.isFinite(r) || a < 0 || r < 0) out[l.id] = "Enter quantities of zero or more";
      else if (Math.abs(r3(a + r) - l.qty) > 0.0005) out[l.id] = `Accepted + rejected must equal ${l.qty}`;
      else if (r > 0 && !row.notes.trim()) out[l.id] = "Give the reason for the rejected quantity";
    }
    return out;
  }, [lines, rows]);
  const totals = useMemo(() => lines.reduce((s, l) => ({
    accepted: r3(s.accepted + (Number(rows[l.id]?.accepted) || 0)),
    rejected: r3(s.rejected + (Number(rows[l.id]?.rejected) || 0)),
  }), { accepted: 0, rejected: 0 }), [lines, rows]);
  const allRejected = totals.accepted <= 0.0005 && lines.length > 0;

  const set = (id: number, patch: Partial<Row>) => setRows((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  const acceptedChanged = (l: InspectionLine, value: string) => {
    const a = Number(value);
    set(l.id, Number.isFinite(a) && a >= 0 && a <= l.qty ? { accepted: value, rejected: String(r3(l.qty - a)) } : { accepted: value });
  };
  // Either box keeps accepted + rejected = the challan quantity (the server's rule).
  const rejectedChanged = (l: InspectionLine, value: string) => {
    const r = Number(value);
    set(l.id, Number.isFinite(r) && r >= 0 && r <= l.qty ? { rejected: value, accepted: String(r3(l.qty - r)) } : { rejected: value });
  };

  async function submit() {
    setError(null);
    setDone(null);
    if (Object.keys(problems).length) {
      setError("Fix the highlighted lines first");
      return;
    }
    if (allRejected && !window.confirm(`Reject everything on ${number}? The challan is cancelled.`)) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/dispatch/${dispatchId}/inspection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          remarks: remarks.trim() || null,
          lines: lines.map((l) => ({
            lineId: l.id,
            accepted: Number(rows[l.id].accepted),
            rejected: Number(rows[l.id].rejected),
            notes: rows[l.id].notes.trim() || null,
          })),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; qualityCheck?: string; status?: string };
      if (!res.ok) {
        setError(data.error || `Could not record the inspection (HTTP ${res.status})`);
        return;
      }
      setDone(data.status === "CANCELLED"
        ? `Inspection ${data.qualityCheck ?? ""} recorded: everything rejected, ${number} is cancelled.`
        : `Inspection ${data.qualityCheck ?? ""} recorded. ${number} can be dispatched with the accepted quantities.`);
      router.refresh();
    } catch {
      setError("Network error — the inspection was not saved");
    } finally {
      setBusy(false);
    }
  }

  const input = "w-full rounded-md border border-slate-300 px-2 py-1 text-right text-sm tabular-nums focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500";
  return (
    <div className="space-y-3" data-testid="dispatch-inspection-form">
      <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
        <table className="w-full min-w-[640px] border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2">Item</th>
              <th className="px-3 py-2 text-right">Challan qty</th>
              <th className="w-28 px-3 py-2 text-right">Accepted</th>
              <th className="w-28 px-3 py-2 text-right">Rejected</th>
              <th className="px-3 py-2">Rejection reason</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {lines.map((l) => {
              const row = rows[l.id];
              const problem = problems[l.id];
              return (
                <tr key={l.id} className={problem ? "bg-rose-50/40" : undefined}>
                  <td className="px-3 py-2 align-top">
                    <span className="font-medium text-slate-800">{l.itemCode}</span> <span className="text-xs text-slate-500">{l.itemName}</span>
                    {problem && <p className="mt-1 text-xs text-rose-700" role="alert">{problem}</p>}
                  </td>
                  <td className="px-3 py-2 text-right align-top tabular-nums">{l.qty} <span className="text-xs text-slate-400">{l.uom}</span></td>
                  <td className="px-3 py-2 align-top">
                    <input type="number" min={0} max={l.qty} step="any" className={input} value={row.accepted}
                      aria-label={`Accepted quantity for ${l.itemCode}`} onChange={(e) => acceptedChanged(l, e.target.value)} />
                  </td>
                  <td className="px-3 py-2 align-top">
                    <input type="number" min={0} max={l.qty} step="any" className={input} value={row.rejected}
                      aria-label={`Rejected quantity for ${l.itemCode}`} onChange={(e) => rejectedChanged(l, e.target.value)} />
                  </td>
                  <td className="px-3 py-2 align-top">
                    <input type="text" maxLength={500} className="w-full rounded-md border border-slate-300 px-2 py-1 text-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                      value={row.notes} placeholder={Number(row.rejected) > 0 ? "Required: what is wrong" : "Optional"}
                      aria-label={`Rejection reason for ${l.itemCode}`} onChange={(e) => set(l.id, { notes: e.target.value })} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <label className="block text-sm">
        <span className="mb-1 block text-xs font-medium text-slate-600">Inspection remarks (optional)</span>
        <textarea rows={2} maxLength={1000} value={remarks} onChange={(e) => setRemarks(e.target.value)}
          className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500" />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs text-slate-500">
          {totals.accepted} accepted · {totals.rejected} rejected
          {allRejected ? " — rejecting everything cancels the challan" : totals.rejected > 0 ? " — the challan ships the accepted quantities" : ""}
        </span>
        <Button variant="primary" disabled={busy} onClick={() => void submit()}>
          {busy ? <RefreshCcw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />}
          <span>Record inspection</span>
        </Button>
      </div>
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-inset ring-rose-200" role="alert">{error}</p>}
      {done && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-inset ring-emerald-200" role="status">{done}</p>}
    </div>
  );
}
