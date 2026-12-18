"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "./ui";

export type ChecklistItemT = { key: string; label: string; done: boolean };

/** UTech's fixed 6-item manufacturing checklist + work-status control. */
export function ChecklistPanel({
  jobcardId, checklist, workStatus, canEdit,
}: {
  jobcardId: number; checklist: ChecklistItemT[]; workStatus: string; canEdit: boolean;
}) {
  const router = useRouter();
  const [items, setItems] = useState(checklist);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(next: ChecklistItemT[], ws?: string) {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/jobcards/${jobcardId}/progress`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checklist: next, ...(ws ? { workStatus: ws } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Update failed");
      setItems(next);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  function toggle(i: number) {
    if (!canEdit || busy) return;
    const next = items.map((it, idx) => (idx === i ? { ...it, done: !it.done } : it));
    // keep the UTech status rhythm in sync with checklist milestones
    let ws: string | undefined;
    const doneCount = next.filter((x) => x.done).length;
    if (doneCount === 0) ws = "NOT_STARTED";
    else if (doneCount >= next.length) ws = "COMPLETED";
    else if (next[3]?.done && !next[5]?.done) ws = "TESTING";
    else ws = "IN_PROGRESS";
    save(next, ws);
  }

  function setWorkStatus(v: string) {
    if (!canEdit || busy) return;
    save(items, v);
  }

  const done = items.filter((i) => i.done).length;

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex items-center gap-3 border-b border-slate-100 px-4 py-3">
        <span className="text-sm font-semibold text-slate-800">Shop-floor checklist</span>
        <span className="text-xs text-slate-400">{done}/{items.length} done</span>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-slate-400">work status</span>
          {canEdit ? (
            <select value={workStatus} disabled={busy} onChange={(e) => setWorkStatus(e.target.value)}
              className="rounded-md border-0 bg-white text-xs ring-1 ring-slate-200 px-2 py-1">
              {["NOT_STARTED", "IN_PROGRESS", "TESTING", "COMPLETED"].map((s) => <option key={s} value={s}>{s.replace("_", " ")}</option>)}
            </select>
          ) : (
            <Badge status={workStatus} />
          )}
        </div>
      </div>
      {error && <p className="px-4 py-2 text-xs text-rose-600">{error}</p>}
      <div className="grid gap-1.5 p-4 sm:grid-cols-2">
        {items.map((it, i) => (
          <label key={it.key} className={`flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-sm ring-1 transition-colors ${
            it.done ? "bg-emerald-50 text-emerald-800 ring-emerald-100" : "bg-slate-50 text-slate-600 ring-slate-100"
          } ${canEdit ? "hover:ring-indigo-200" : ""}`}>
            <input type="checkbox" checked={it.done} disabled={!canEdit || busy} onChange={() => toggle(i)}
              className="h-4 w-4 rounded accent-emerald-600" />
            <span className={it.done ? "line-through decoration-emerald-400/70" : ""}>{it.label}</span>
          </label>
        ))}
      </div>
      <div className="border-t border-slate-100 px-4 py-3">
        <div className="h-1.5 overflow-hidden rounded-full bg-slate-100">
          <div className="h-full rounded-full bg-indigo-600 transition-all duration-500" style={{ width: `${Math.round((done / items.length) * 100)}%` }} />
        </div>
      </div>
    </div>
  );
}
