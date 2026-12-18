"use client";

import { fmtDate } from "@/lib/format";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Badge } from "./ui";
import { PlayCircle, CheckCircle2, RotateCcw, XCircle, MessageSquare, Send, History } from "lucide-react";

export type AssignmentRow = {
  id: number;
  status: string;
  attachment: { id: number; filename: string; category: string; refId: number } | null;
  attachmentId: number;
  department: { id: number; name: string } | null;
  assignedBy: { id: number; name: string } | null;
  assignedTo: { id: number; name: string; role: string } | null;
  reviewedBy?: { id: number; name: string } | null;
  instructions: string | null;
  priority: string;
  dueDate: string | Date | null;
  pageNumbers: string | null;
  parentAssignmentId?: number | null;
  assignedAt: string | Date;
  startedAt: string | Date | null;
  submittedAt?: string | Date | null;
  completedAt: string | Date | null;
  completionRemarks: string | null;
  reworkReason?: string | null;
  revision?: number;
  reviewEvents?: { id: number; action: string; toStatus: string; remarks: string | null; createdAt: string | Date; actor: { id: number; name: string } }[];
};

/** Drawing task with explicit submission, independent review and rework history. */
export function AssignmentItem({ a, viewerId, showFile = false, linkToJobcard = false }: {
  a: AssignmentRow; viewerId: number; showFile?: boolean; linkToJobcard?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [remark, setRemark] = useState("");
  const [mode, setMode] = useState<"submit" | "rework" | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const isAssignee = a.assignedTo?.id === viewerId;
  const isAssigner = a.assignedBy?.id === viewerId;
  const pages = a.pageNumbers ? JSON.parse(a.pageNumbers) as number[] : null;
  const open = !["COMPLETED", "CANCELLED"].includes(a.status);
  const overdue = a.dueDate && open && new Date(a.dueDate) < new Date();

  async function act(action: string, extra?: Record<string, unknown>) {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/assignments/${a.id}/${action}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(extra ?? {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Action failed");
      setMode(null); setRemark(""); router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally { setBusy(false); }
  }

  function submitMode(next: "submit" | "rework") {
    setMode(next); setRemark(next === "rework" ? a.reworkReason ?? "" : a.completionRemarks ?? ""); setError("");
  }

  return (
    <div className={`px-4 py-3 ${overdue ? "bg-rose-50/40" : ""}`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-52 flex-1">
          {showFile && a.attachment && (linkToJobcard ? (
            <Link href={`/jobcards/${a.attachment.refId}`} className="text-sm font-medium text-indigo-700 hover:underline">{a.attachment.filename}</Link>
          ) : (
            <a href={`/api/attachments/file/${a.attachment.id}`} target="_blank" rel="noreferrer" className="text-sm font-medium text-indigo-700 hover:underline">{a.attachment.filename}</a>
          ))}
          {showFile && a.attachment && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">{a.attachment.category}</span>}
          {showFile && a.attachment && !linkToJobcard && <Link href={`/jobcards/${a.attachment.refId}`} className="ml-2 text-[11px] font-medium text-indigo-600 hover:underline">Open jobcard →</Link>}
          {pages && <span className="ml-1 text-[11px] text-slate-400">pages {pages.join(", ")}</span>}
          {!pages && <span className="ml-1 text-[11px] text-slate-400">whole PDF</span>}
          <div className="mt-0.5 text-xs text-slate-500">
            {a.assignedBy?.name} → {a.assignedTo?.name}{a.department ? ` · ${a.department.name}` : ""}{a.parentAssignmentId ? " · department task" : ""}
            {a.revision && a.revision > 1 ? ` · revision ${a.revision}` : ""}
          </div>
          {a.instructions && <div className="mt-1 flex gap-1 text-[11px] italic text-slate-500"><MessageSquare className="mt-0.5 h-3 w-3 shrink-0" />{a.instructions}</div>}
          {a.completionRemarks && <div className="mt-1 text-[11px] text-emerald-700">Submission: {a.completionRemarks}</div>}
          {a.reworkReason && <div className="mt-1 rounded bg-rose-50 px-2 py-1 text-[11px] text-rose-700 ring-1 ring-rose-100">Rework: {a.reworkReason}</div>}
          {a.reviewedBy && <div className="mt-1 text-[11px] text-slate-400">Reviewed by {a.reviewedBy.name}</div>}
        </div>
        <div className="flex flex-col items-end gap-1.5">
          <div className="flex items-center gap-1.5"><Badge status={a.priority} /><Badge status={a.status} /></div>
          <div className="flex items-center gap-1.5 whitespace-nowrap text-[10px] text-slate-400">
            {a.dueDate ? <span>due {fmtDate(a.dueDate)}</span> : ""}{overdue ? <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">overdue</span> : ""}
          </div>
          <div className="flex flex-wrap justify-end gap-1.5">
            {isAssignee && ["ASSIGNED", "REOPENED"].includes(a.status) && <SmallBtn onClick={() => act("start")} disabled={busy} tone="primary"><PlayCircle className="h-3 w-3" />Start</SmallBtn>}
            {isAssignee && a.status === "IN_PROGRESS" && <SmallBtn onClick={() => submitMode("submit")} disabled={busy} tone="success"><Send className="h-3 w-3" />Submit for review</SmallBtn>}
            {isAssigner && a.status === "SUBMITTED" && <SmallBtn onClick={() => act("approve", { remarks: "Approved" })} disabled={busy} tone="success"><CheckCircle2 className="h-3 w-3" />Approve</SmallBtn>}
            {isAssigner && ["SUBMITTED", "COMPLETED"].includes(a.status) && <SmallBtn onClick={() => submitMode("rework")} disabled={busy} tone="secondary"><RotateCcw className="h-3 w-3" />Rework</SmallBtn>}
            {isAssigner && a.status === "ASSIGNED" && <SmallBtn onClick={() => act("cancel")} disabled={busy} tone="danger"><XCircle className="h-3 w-3" />Cancel</SmallBtn>}
            {!!a.reviewEvents?.length && <SmallBtn onClick={() => setShowHistory((value) => !value)} tone="secondary"><History className="h-3 w-3" />History</SmallBtn>}
          </div>
        </div>
      </div>
      {mode && (
        <div className="mt-2 ml-auto max-w-xl space-y-1.5 rounded-md bg-slate-50 p-2 ring-1 ring-slate-200">
          <textarea rows={2} required placeholder={mode === "submit" ? "What did you complete? Add measurements/notes for the reviewer" : "Reason required — explain exactly what must be corrected"}
            value={remark} onChange={(e) => setRemark(e.target.value)} className="w-full rounded border-0 text-xs ring-1 ring-slate-200 px-2 py-1" />
          <div className="flex justify-end gap-1.5">
            <SmallBtn onClick={() => setMode(null)} tone="secondary">Cancel</SmallBtn>
            <SmallBtn onClick={() => act(mode === "submit" ? "complete" : "rework", mode === "submit" ? { completionRemarks: remark } : { reworkReason: remark })} tone={mode === "submit" ? "success" : "danger"} disabled={busy || !remark.trim()}>
              {mode === "submit" ? "Confirm submission" : "Send for rework"}
            </SmallBtn>
          </div>
        </div>
      )}
      {showHistory && !!a.reviewEvents?.length && (
        <div className="mt-2 rounded-md bg-slate-50 p-2 text-[11px] text-slate-600 ring-1 ring-slate-100">
          {a.reviewEvents.map((event) => <div key={event.id} className="flex flex-wrap gap-2 border-b border-slate-100 py-1 last:border-0"><strong>{event.action}</strong><span>{event.actor.name}</span><span>{fmtDate(event.createdAt)}</span><span className="flex-1">{event.remarks}</span><Badge status={event.toStatus} /></div>)}
        </div>
      )}
      {error && <p className="mt-2 text-right text-[11px] text-rose-600">{error}</p>}
    </div>
  );
}

function SmallBtn({ children, onClick, disabled, tone }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; tone: string }) {
  const tones: Record<string, string> = {
    primary: "bg-indigo-600 text-white hover:bg-indigo-500", success: "bg-emerald-600 text-white hover:bg-emerald-500",
    secondary: "bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100", danger: "bg-white text-rose-600 ring-1 ring-rose-100 hover:bg-rose-50",
  };
  return <button disabled={disabled} onClick={onClick} className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${tones[tone]} ${disabled ? "opacity-50" : ""}`}>{children}</button>;
}
