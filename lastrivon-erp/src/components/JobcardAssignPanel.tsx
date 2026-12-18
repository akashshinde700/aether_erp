"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "./ui";
import { UserCog, HardHat } from "lucide-react";

export type UserOpt = { id: number; name: string; role: string; department?: { id: number; name: string } | null };

/** Jobcard-level assignment: pick the Operator who runs the job and the
 *  Project Engineer who owns it (UTech's two ownership markers). */
export function JobcardAssignPanel({
  jobcardId, currentOperatorId, currentEngineerId, operators, engineers,
}: {
  jobcardId: number; currentOperatorId: number | null; currentEngineerId: number | null;
  operators: UserOpt[]; engineers: UserOpt[];
}) {
  const router = useRouter();
  const [op, setOp] = useState(currentOperatorId ? String(currentOperatorId) : "");
  const [pe, setPe] = useState(currentEngineerId ? String(currentEngineerId) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/jobcards/${jobcardId}/assign`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          assignedOperatorId: op ? Number(op) : null,
          projectEngineerId: pe ? Number(pe) : null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Assign failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Assignment</div>
      <div className="grid gap-4 p-4 sm:grid-cols-2">
        <div>
          <label className="mb-1 flex items-center gap-1.5 text-xs font-medium text-slate-600">
            <HardHat className="h-3.5 w-3.5 text-indigo-500" /> Assigned operator (runs the job)
          </label>
          <select value={op} onChange={(e) => setOp(e.target.value)} disabled={busy}
            className="w-full rounded-md border-0 text-sm ring-1 ring-slate-200 px-3 py-2">
            <option value="">— unassigned —</option>
            {operators.map((u) => (
              <option key={u.id} value={u.id}>{u.name}{u.department ? ` (${u.department.name})` : ""}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 flex items-center gap-1.5 text-xs font-medium text-slate-600">
            <UserCog className="h-3.5 w-3.5 text-indigo-500" /> Project engineer (owns the project)
          </label>
          <select value={pe} onChange={(e) => setPe(e.target.value)} disabled={busy}
            className="w-full rounded-md border-0 text-sm ring-1 ring-slate-200 px-3 py-2">
            <option value="">— unassigned —</option>
            {engineers.map((u) => (
              <option key={u.id} value={u.id}>{u.name}{u.department ? ` (${u.department.name})` : ""}</option>
            ))}
          </select>
        </div>
      </div>
      {error && <p className="px-4 pb-2 text-xs text-rose-600">{error}</p>}
      <div className="border-t border-slate-100 px-4 py-3">
        <Button onClick={save} disabled={busy}>{busy ? "Saving…" : "Save assignment"}</Button>
      </div>
    </div>
  );
}
