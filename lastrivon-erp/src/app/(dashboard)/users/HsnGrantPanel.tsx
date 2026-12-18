"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export type HsnGrantRow = {
  id: number;
  name: string;
  email: string;
  role: string;
  canApproveHsn: boolean;
};

/** Grant/revoke the per-user HSN approval access ("jis user ko access diya he").
 *  Admins hold the right by role; every other user can be granted it here. */
export function HsnGrantPanel({ rows, canWrite }: { rows: HsnGrantRow[]; canWrite: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState("");

  async function toggle(u: HsnGrantRow) {
    setBusy(u.id); setError("");
    try {
      const res = await fetch(`/api/users/${u.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ canApproveHsn: !u.canApproveHsn }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Toggle failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(0);
    }
  }

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
        HSN approval access
        <span className="ml-2 font-normal text-slate-400">items created without an HSN code can only receive one after the Admin — or a user granted access here — approves it</span>
      </div>
      {error && <p className="mx-4 mt-3 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">{error}</p>}
      <table className="w-full border-collapse">
        <thead>
          <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
            <th className="px-4 py-2 text-left">User</th>
            <th className="px-4 py-2 text-left">Role</th>
            <th className="px-4 py-2 text-left">HSN approval</th>
            <th className="px-4 py-2 text-right">{canWrite ? "Grant / revoke" : ""}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((u) => (
            <tr key={u.id} className="hover:bg-indigo-50/30">
              <td className="px-4 py-2 text-sm">
                <span className="font-medium text-slate-800">{u.name}</span>
                <span className="block text-xs text-slate-500">{u.email}</span>
              </td>
              <td className="px-4 py-2 text-sm text-slate-600">{u.role.replace(/_/g, " ").toLowerCase()}</td>
              <td className="px-4 py-2 text-sm">
                {u.role === "ADMIN" ? (
                  <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 ring-1 ring-indigo-100">built-in (admin)</span>
                ) : u.canApproveHsn ? (
                  <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 ring-1 ring-emerald-200">granted</span>
                ) : (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500 ring-1 ring-slate-200">—</span>
                )}
              </td>
              <td className="px-4 py-2 text-right">
                {canWrite && u.role !== "ADMIN" && (
                  <button
                    disabled={busy === u.id}
                    onClick={() => toggle(u)}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium ring-1 disabled:opacity-40 ${u.canApproveHsn
                      ? "bg-rose-50 text-rose-700 ring-rose-200 hover:bg-rose-100"
                      : "bg-emerald-50 text-emerald-700 ring-emerald-200 hover:bg-emerald-100"}`}>
                    {u.canApproveHsn ? "Revoke" : "Grant access"}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
