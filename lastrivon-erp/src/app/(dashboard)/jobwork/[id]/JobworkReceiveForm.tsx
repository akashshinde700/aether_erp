"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { jobworkPendingQty } from "@/lib/jobworkQuantities";

export type ReceiveLine = {
  id: number;
  itemCode: string;
  itemName: string;
  qtySent: number;
  qtyUsed: number;
  qtyReceived: number;
  qtyRejected: number;
  qtyReturned: number;
  rate: number | null;
  rejectLocation: string | null;
};

/**
 * Vendor return entry: per line record the good qty back, the qty consumed
 * at the vendor, rejections (with location) and scrap actually returned.
 * Sending it updates balances, expects the pending-return figure, and — when
 * pieces were rejected on a chargeable line — raises a credit note against
 * the vendor's processing charges automatically.
 */
export function JobworkReceiveForm({ challanId, lines, canReceive }: {
  challanId: number; lines: ReceiveLine[]; canReceive: boolean;
}) {
  const router = useRouter();
  const [vals, setVals] = useState<Record<string, Record<number, string>>>({ received: {}, used: {}, rejected: {}, returned: {}, rejectLocation: {} });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  if (!canReceive) return null;

  function set(field: string, id: number, v: string) {
    setVals((s) => ({ ...s, [field]: { ...(s[field] ?? {}), [id]: v } }));
  }
  const n = (field: string, id: number) => Number(vals[field]?.[id] ?? 0) || 0;

  async function submit() {
    setBusy(true); setError(""); setMsg("");
    try {
      type QtyField = "received" | "used" | "rejected" | "returned";
      const qtyFields: QtyField[] = ["received", "used", "rejected", "returned"];
      const body: Partial<Record<QtyField, Record<number, number>>> & { rejectLocation?: Record<number, string> } = {};
      for (const l of lines) {
        for (const f of qtyFields) {
          if (n(f, l.id) > 0) {
            const bucket = body[f] ?? {};
            bucket[l.id] = n(f, l.id);
            body[f] = bucket;
          }
        }
        const loc = (vals.rejectLocation?.[l.id] ?? "").trim();
        if (loc) {
          const locs = body.rejectLocation ?? {};
          locs[l.id] = loc;
          body.rejectLocation = locs;
        }
      }
      if (Object.keys(body).length === 0) {
        throw new Error("Enter at least one quantity or reject location");
      }
      const res = await fetch(`/api/jobwork/${challanId}/receive`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Receive failed");
      setMsg(data.note ? `Saved. Credit note ${data.note} raised for the rejections.` : "Saved.");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
        Record vendor return — good back / used at vendor / rejected / scrap returned
      </div>
      {error && <p className="m-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {msg && <p className="m-3 rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-700 ring-1 ring-emerald-200">{msg}</p>}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Item</th>
              <th className="px-2 py-2 text-right">Good back</th>
              <th className="px-2 py-2 text-right">Used at vendor</th>
              <th className="px-2 py-2 text-right">Rejected</th>
              <th className="px-2 py-2 text-right">Rejected returned (subset)</th>
              <th className="px-3 py-2 text-left">Reject location</th>
              <th className="px-3 py-2 text-right">Pending return</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {lines.map((l) => {
              const previewPending = jobworkPendingQty({
                qtySent: l.qtySent,
                qtyUsed: l.qtyUsed + n("used", l.id),
                qtyReceived: l.qtyReceived + n("received", l.id),
                qtyRejected: l.qtyRejected + n("rejected", l.id),
                qtyReturned: l.qtyReturned + n("returned", l.id),
              });
              return (
                <tr key={l.id}>
                  <td className="px-3 py-2">
                    <span className="font-medium text-slate-800">{l.itemCode}</span>
                    <span className="block text-xs text-slate-400">{l.itemName} · sent {l.qtySent}{l.rate ? ` · ₹${l.rate}/unit` : ""}</span>
                  </td>
                  <td className="px-2 py-2 text-right">
                    <input type="number" min="0" step="any" value={vals.received?.[l.id] ?? ""} onChange={(e) => set("received", l.id, e.target.value)}
                      className="w-24 rounded-md border-0 px-2 py-1 text-right text-sm ring-1 ring-slate-200" />
                  </td>
                  <td className="px-2 py-2 text-right">
                    <input type="number" min="0" step="any" value={vals.used?.[l.id] ?? ""} onChange={(e) => set("used", l.id, e.target.value)}
                      className="w-24 rounded-md border-0 px-2 py-1 text-right text-sm ring-1 ring-slate-200" />
                  </td>
                  <td className="px-2 py-2 text-right">
                    <input type="number" min="0" step="any" value={vals.rejected?.[l.id] ?? ""} onChange={(e) => set("rejected", l.id, e.target.value)}
                      className="w-24 rounded-md border-0 px-2 py-1 text-right text-sm ring-1 ring-slate-200" />
                  </td>
                  <td className="px-2 py-2 text-right">
                    <input type="number" min="0" step="any" value={vals.returned?.[l.id] ?? ""} onChange={(e) => set("returned", l.id, e.target.value)}
                      className="w-24 rounded-md border-0 px-2 py-1 text-right text-sm ring-1 ring-slate-200" />
                  </td>
                  <td className="px-3 py-2">
                    <input type="text" placeholder="e.g. Vendor rack B2 / WH-REJ" value={vals.rejectLocation?.[l.id] ?? ""} onChange={(e) => set("rejectLocation", l.id, e.target.value)}
                      className="w-44 rounded-md border-0 px-2 py-1 text-sm ring-1 ring-slate-200" />
                  </td>
                  <td className="px-3 py-2 text-right font-medium tabular-nums text-slate-700">{previewPending.toFixed(2)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-4 py-3">
        <p className="text-[11px] leading-4 text-slate-500">
          Pending = sent − used − good back − total rejected. Rejected returned is a subset of rejected, stays in quarantine and never posts available stock. New rejections on a charged line raise one credit note.
        </p>
        <button onClick={submit} disabled={busy}
          className="shrink-0 rounded-md bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50">
          {busy ? "Saving…" : "Record return"}
        </button>
      </div>
    </div>
  );
}
