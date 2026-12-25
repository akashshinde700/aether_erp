"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RotateCcw } from "lucide-react";
import { Button } from "../ui";

/** Manager-only: reopen a completed jobcard with a mandatory reason (and optionally reopen department work). */
export function RevertButton({ jobcardId, departments }: {
  jobcardId: number;
  /** Departments whose submitted/approved drawing work can be reopened along with the jobcard. */
  departments: { id: number; name: string }[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [target, setTarget] = useState<"IN_PROGRESS" | "ON_HOLD">("IN_PROGRESS");
  const [reopen, setReopen] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/jobcards/${jobcardId}/revert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason, targetStatus: target, reopenDepartmentIds: reopen }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || "Could not revert the jobcard");
      setOpen(false);
      setReason("");
      setReopen([]);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}><RotateCcw className="mr-1 inline h-3.5 w-3.5" />Revert</Button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={(e) => e.target === e.currentTarget && !busy && setOpen(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="revert-title" className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-2xl">
            <div>
              <h3 id="revert-title" className="text-base font-semibold text-slate-900">Revert completed jobcard</h3>
              <p className="mt-0.5 text-xs text-slate-500">The jobcard goes back to work. The reason is recorded on the timeline and the Project Engineer and department heads are notified.</p>
            </div>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Reason (required)</span>
              <textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000}
                placeholder="e.g. Customer reported a leak on 2 bodies — re-machine and re-test"
                className="w-full rounded-md border-0 px-3 py-2 text-sm ring-1 ring-slate-200 focus:ring-2 focus:ring-indigo-400" />
            </label>
            <fieldset className="space-y-1">
              <legend className="text-xs font-medium text-slate-600">Move the jobcard to</legend>
              {([["IN_PROGRESS", "In progress — work resumes"], ["ON_HOLD", "On hold — wait for a decision"]] as const).map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 text-sm text-slate-700">
                  <input type="radio" name="revert-target" checked={target === value} onChange={() => setTarget(value)} />{label}
                </label>
              ))}
            </fieldset>
            {departments.length > 0 && (
              <fieldset className="space-y-1">
                <legend className="text-xs font-medium text-slate-600">Also reopen drawing work for</legend>
                {departments.map((dept) => (
                  <label key={dept.id} className="flex items-center gap-2 text-sm text-slate-700">
                    <input type="checkbox" checked={reopen.includes(dept.id)}
                      onChange={(e) => setReopen((current) => (e.target.checked ? [...current, dept.id] : current.filter((id) => id !== dept.id)))} />
                    {dept.name}
                  </label>
                ))}
              </fieldset>
            )}
            {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
              <Button variant="danger" onClick={submit} disabled={busy || reason.trim().length < 5}>{busy ? "Reverting…" : "Revert jobcard"}</Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
