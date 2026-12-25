"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, XCircle, Info, Flag, Loader2 } from "lucide-react";
import type { JobcardReadiness } from "@/server/api/ext/jobcards";

/**
 * "Ready to complete?" checklist: every server-side completion gate with its
 * current state, so nobody has to press Complete to find out what is blocking.
 */
export function ReadinessPanel({ jobcardId, readiness, canComplete, summary }: {
  jobcardId: number;
  readiness: JobcardReadiness;
  canComplete: boolean;
  /** Shown in the confirmation dialog, e.g. "Good 50 of 50". */
  summary: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const blocking = readiness.items.filter((item) => item.blocking && item.key !== "status");
  const advisory = readiness.items.filter((item) => !item.blocking);
  const statusItem = readiness.items.find((item) => item.key === "status");
  const open = statusItem?.ok ?? true;

  async function complete() {
    if (!window.confirm(`Complete this project? ${summary}. Managers and the Project Engineer will be notified.`)) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/jobcards/${jobcardId}/complete`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || "Could not complete the jobcard");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;
  const remaining = blocking.filter((item) => !item.ok).length;

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
        <Flag className="h-4 w-4 text-indigo-500" />
        <span className="text-sm font-semibold text-slate-800">Ready to complete?</span>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${remaining ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"}`}>
          {remaining ? `${remaining} thing${remaining === 1 ? "" : "s"} blocking` : "All checks passed"}
        </span>
        {canComplete && (
          <button type="button" onClick={complete} disabled={busy || !readiness.ready}
            title={readiness.ready ? "Close the project" : "Clear the blocking items first"}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-slate-300">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Complete project
          </button>
        )}
      </div>
      <ul className="divide-y divide-slate-50">
        {blocking.map((item) => (
          <li key={item.key} className="flex items-start gap-2 px-4 py-2">
            {item.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />}
            <div className="min-w-0">
              <div className={`text-sm font-medium ${item.ok ? "text-slate-700" : "text-slate-900"}`}>{item.label}</div>
              <div className={`text-xs ${item.ok ? "text-slate-400" : "text-rose-700"}`}>{item.detail}</div>
            </div>
          </li>
        ))}
        {advisory.map((item) => (
          <li key={item.key} className="flex items-start gap-2 px-4 py-2">
            {item.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" /> : <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />}
            <div className="min-w-0">
              <div className="text-sm text-slate-600">{item.label} <span className="text-[10px] uppercase tracking-wide text-slate-400">advisory</span></div>
              <div className="text-xs text-slate-400">{item.detail}</div>
            </div>
          </li>
        ))}
      </ul>
      {error && <p className="border-t border-slate-100 px-4 py-2 text-xs text-rose-700">{error}</p>}
    </div>
  );
}
