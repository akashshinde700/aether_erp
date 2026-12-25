"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui";
import { fmtDate } from "@/lib/format";

export type HsnRow = {
  id: number;
  itemCode: string;
  itemName: string;
  itemId: number;
  status: string;
  urgency: string;
  hsn: string | null;
  requestedBy: string;
  approvedBy: string | null;
  requestedAt: string;
  dueAt: string;
  notifiedAt: string | null;
};

/** Standard steel & forging HSN dropdown — the "send HSN" list. */
export const HSN_OPTIONS = [
  { value: "720610", label: "720610 — Iron/steel scrap" },
  { value: "721420", label: "721420 — Bars & rods of iron/steel" },
  { value: "721810", label: "721810 — Steel forgings" },
  { value: "721910", label: "721910 — Stainless steel plate" },
  { value: "722090", label: "722090 — Stainless steel sheet/strip" },
  { value: "722519", label: "722519 — Alloy steel flat-rolled" },
  { value: "722620", label: "722620 — Alloy steel bars & rods" },
  { value: "730410", label: "730410 — Welded tubes & pipes" },
  { value: "730490", label: "730490 — Seamless tubes & pipes" },
  { value: "730890", label: "730890 — Steel structures & parts" },
  { value: "732619", label: "732619 — Forged articles of iron/steel" },
  { value: "732690", label: "732690 — Other steel articles" },
  { value: "820770", label: "820770 — Forging dies & tools" },
];

/**
 * `now` is the server's render time (ISO). Using it instead of `new Date()` keeps the
 * server HTML and the hydrating client identical (no React #418 on the overdue/"in Nd" cells).
 */
export function HsnApprovalsTable({ rows, canDecide, canSubmit, now }: { rows: HsnRow[]; canDecide: boolean; canSubmit: boolean; now: string }) {
  const router = useRouter();
  const [picks, setPicks] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState("");

  async function call(id: number, action: string, body?: Record<string, unknown>) {
    setBusy(id); setError("");
    try {
      const res = await fetch(`/api/hsn-approvals/${id}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(0);
    }
  }

  const open = rows.filter((r) => r.status === "PENDING" || r.status === "SUBMITTED");
  const closed = rows.filter((r) => r.status === "APPROVED" || r.status === "CLOSED");
  const days = (a: string, b: string) => Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400000);

  return (
    <div className="space-y-6">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
        <table className="w-full border-collapse bg-white">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Item</th>
              <th className="px-3 py-2 text-left">Urgency</th>
              <th className="px-3 py-2 text-left">Status</th>
              <th className="px-3 py-2 text-left">Proposed by</th>
              <th className="px-3 py-2 text-left">Opened</th>
              <th className="px-3 py-2 text-left">Reminder due</th>
              <th className="px-3 py-2 text-left">Send HSN (dropdown)</th>
              <th className="px-3 py-2 text-left" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {open.map((r) => {
              const overdue = new Date(r.dueAt).getTime() <= new Date(now).getTime();
              return (
                <tr key={r.id} className="hover:bg-indigo-50/30">
                  <td className="px-3 py-2">
                    <a href={`/items/${r.itemId}`} className="text-sm font-medium text-indigo-700 hover:underline">{r.itemCode}</a>
                    <span className="block text-xs text-slate-500">{r.itemName}</span>
                  </td>
                  <td className="px-3 py-2">
                    {canSubmit ? (
                      <button
                        disabled={busy === r.id}
                        onClick={() => call(r.id, "urgency", { urgency: r.urgency === "URGENT" ? "OPTIONAL" : "URGENT" })}
                        className="text-[11px] font-medium rounded-full px-2 py-1 ring-1 cursor-pointer disabled:opacity-40"
                        title="Toggle urgent/optional">
                        {r.urgency === "URGENT"
                          ? <span className="bg-rose-50 text-rose-700 ring-rose-200">URGENT ⇄</span>
                          : <span className="bg-slate-100 text-slate-600 ring-slate-200">optional ⇄</span>}
                      </button>
                    ) : (
                      <Badge status={r.urgency === "URGENT" ? "URGENT" : "PLAIN"} label={r.urgency === "URGENT" ? "URGENT" : "optional"} />
                    )}
                  </td>
                  <td className="px-3 py-2 text-sm"><Badge status={r.status === "SUBMITTED" ? "CONFIRMED" : "PENDING"} label={r.status === "SUBMITTED" ? "awaiting approval" : r.status.toLowerCase()} /></td>
                  <td className="px-3 py-2 text-sm">{r.requestedBy}{r.hsn && r.status === "SUBMITTED" && <span className="block text-xs text-slate-500">proposed <b>{r.hsn}</b></span>}</td>
                  <td className="px-3 py-2 text-sm">{fmtDate(r.requestedAt)}</td>
                  <td className="px-3 py-2 text-sm">
                    {overdue
                      ? <span className="font-medium text-rose-600">reminder firing now (weekly until closed)</span>
                      : <span>{fmtDate(r.dueAt)} · in {days(now, r.dueAt)}d</span>}
                  </td>
                  <td className="px-3 py-2">
                    <select
                      disabled={!canSubmit}
                      className="rounded-md border-0 px-2.5 py-1.5 text-xs ring-1 ring-slate-200 disabled:bg-slate-50 disabled:text-slate-400"
                      value={picks[r.id] ?? r.hsn ?? ""}
                      onChange={(e) => setPicks((s) => ({ ...s, [r.id]: e.target.value }))}>
                      <option value="">Pick HSN…</option>
                      {HSN_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      {r.hsn && !HSN_OPTIONS.some((o) => o.value === r.hsn) && <option value={r.hsn}>{r.hsn} (typed)</option>}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex gap-1.5">
                      {canSubmit && (
                        <button disabled={busy === r.id || !(picks[r.id] ?? r.hsn)} onClick={() => call(r.id, "submit", { hsn: picks[r.id] ?? r.hsn })}
                          className="rounded bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100 disabled:opacity-40">Send</button>
                      )}
                      {canDecide && (
                        <>
                          <button
                            disabled={busy === r.id || !r.hsn || (picks[r.id] !== undefined && picks[r.id] !== r.hsn)}
                            title={picks[r.id] !== undefined && picks[r.id] !== r.hsn ? "Click Send first to save the selected HSN code" : undefined}
                            onClick={() => call(r.id, "approve")}
                            className="rounded bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-100 hover:bg-emerald-100 disabled:opacity-40">Approve</button>
                          <button disabled={busy === r.id} onClick={() => call(r.id, "close")}
                            className="rounded bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100 disabled:opacity-40">Close</button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {open.length === 0 && (
              <tr><td colSpan={8} className="px-3 py-8 text-center text-sm text-slate-400">No open HSN tasks — every item master carries an HSN code.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {closed.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-800">Closed tasks</h3>
          <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
            <table className="w-full border-collapse bg-white">
              <thead>
                <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 text-left">Item</th>
                  <th className="px-3 py-2 text-left">Status</th>
                  <th className="px-3 py-2 text-left">HSN</th>
                  <th className="px-3 py-2 text-left">Approved by</th>
                  <th className="px-3 py-2 text-left">Closed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {closed.map((r) => (
                  <tr key={r.id}>
                    <td className="px-3 py-2 text-sm">{r.itemCode} · {r.itemName}</td>
                    <td className="px-3 py-2 text-sm"><Badge status={r.status === "APPROVED" ? "COMPLETED" : "CANCELLED"} label={r.status.toLowerCase()} /></td>
                    <td className="px-3 py-2 text-sm">{r.hsn ?? "-"}</td>
                    <td className="px-3 py-2 text-sm">{r.approvedBy ?? "-"}</td>
                    <td className="px-3 py-2 text-sm">{r.status === "APPROVED" ? fmtDate(r.dueAt) : "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
