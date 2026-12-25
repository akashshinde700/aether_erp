"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock, RefreshCcw } from "lucide-react";
import { sendJson } from "./http";

type PlanResult = { planned: number; plannedStart: string; plannedFinish: string; lateDays: number };

/** Re-plan the planned start / end of a jobcard's open operations (POST /jobcards/:id/plan-operations). */
export function ReplanButton({ jobcardId, number }: { jobcardId: number; number: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function run() {
    if (!window.confirm(`Re-plan the open operations of ${number} from today (or its start date), one after another on their work centers' calendars?`)) return;
    setBusy(true); setMsg(null);
    try {
      const res = await sendJson<PlanResult>(`/api/jobcards/${jobcardId}/plan-operations`, "POST", {});
      setMsg({ ok: true, text: `${res.planned} op(s): ${res.plannedStart} → ${res.plannedFinish}${res.lateDays > 0 ? `, ${res.lateDays} d late` : ""}` });
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Re-plan failed" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <button type="button" onClick={run} disabled={busy}
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
        title="Re-plan the planned dates of this jobcard's open operations">
        {busy ? <RefreshCcw className="h-3 w-3 animate-spin" aria-hidden="true" /> : <CalendarClock className="h-3 w-3" aria-hidden="true" />}
        Re-plan
      </button>
      {msg && <span role="status" className={msg.ok ? "text-[11px] text-emerald-700" : "text-[11px] text-rose-600"}>{msg.text}</span>}
    </span>
  );
}
