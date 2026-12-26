"use client";

import { fmtDate } from "@/lib/format";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Badge } from "./ui";
import { PlayCircle, CheckCircle2, RotateCcw, XCircle, MessageSquare, Send, History, StickyNote, Paperclip, FileText } from "lucide-react";
import { pageChip, pagesFromJson } from "./pdf/pageRanges";

export type AssignmentOutput = { id: number; filename: string };

export type AssignmentRow = {
  id: number;
  status: string;
  attachment: { id: number; filename: string; category: string; refId: number; pageCount?: number | null } | null;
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
  /** Work output files the assignee attached (Attachment refType ASSIGNMENT). */
  outputs?: AssignmentOutput[];
};

const CATEGORY_LABEL: Record<string, string> = { ASSEMBLY: "Assembly", SUBASSEMBLY: "Sub-assembly", SUBPART: "Sub-part", GENERAL: "Other" };

/** Drawing task with explicit submission, independent review, notes, output files and rework history. */
export function AssignmentItem({ a, viewerId, showFile = false, linkToJobcard = false, canOpenJobcard = true }: {
  a: AssignmentRow;
  viewerId: number;
  showFile?: boolean;
  linkToJobcard?: boolean;
  /** False when the viewer cannot open the drawing's jobcard (openableJobcardIds): no jobcard or PDF link then, the PDF is served under the same rule. */
  canOpenJobcard?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [remark, setRemark] = useState("");
  const [outputFile, setOutputFile] = useState<File | null>(null);
  const [mode, setMode] = useState<"submit" | "rework" | "note" | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const isAssignee = a.assignedTo?.id === viewerId;
  const isAssigner = a.assignedBy?.id === viewerId;
  // Only the person who handed the work down reviews it (server rule).
  const reviewer = isAssigner;
  const pages = pagesFromJson(a.pageNumbers);
  const open = !["COMPLETED", "CANCELLED"].includes(a.status);
  const overdue = a.dueDate && open && new Date(a.dueDate) < new Date();

  async function post(action: string, extra?: Record<string, unknown>) {
    const res = await fetch(`/api/assignments/${a.id}/${action}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(extra ?? {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error || "Action failed");
  }

  async function act(action: string, extra?: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      await post(action, extra);
      setMode(null);
      setRemark("");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (mode === "rework") return act("rework", { reworkReason: remark });
    if (mode === "note") return act("note", { note: remark });
    setBusy(true);
    setError("");
    try {
      if (outputFile) {
        const fd = new FormData();
        fd.set("category", "GENERAL");
        fd.append("files", outputFile, outputFile.name);
        const res = await fetch(`/api/attachments/ASSIGNMENT/${a.id}`, { method: "POST", body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`Output file: ${(data as { error?: string }).error || "upload failed"}`);
        setOutputFile(null);
      }
      await post("complete", { completionRemarks: remark });
      setMode(null);
      setRemark("");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  function openForm(next: "submit" | "rework" | "note") {
    setMode(next);
    setRemark(next === "rework" ? a.reworkReason ?? "" : next === "submit" ? a.completionRemarks ?? "" : "");
    setError("");
  }

  const placeholder = mode === "submit"
    ? "What did you complete? Add measurements/notes for the reviewer"
    : mode === "rework"
      ? "Reason required — explain exactly what must be corrected"
      : "Progress note, question or hand-over detail (visible to everyone on this task)";

  return (
    <div className={`px-4 py-3 ${overdue ? "bg-rose-50/40" : ""}`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-52 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {showFile && a.attachment && (linkToJobcard ? (canOpenJobcard
              ? <Link href={`/jobcards/${a.attachment.refId}`} className="text-sm font-medium text-indigo-700 hover:underline">{a.attachment.filename}</Link>
              : <span className="text-sm font-medium text-slate-800">{a.attachment.filename}</span>
            ) : (
              <a href={`/api/attachments/file/${a.attachment.id}`} target="_blank" rel="noreferrer" className="text-sm font-medium text-indigo-700 hover:underline">{a.attachment.filename}</a>
            ))}
            {showFile && a.attachment && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">{CATEGORY_LABEL[a.attachment.category] ?? a.attachment.category}</span>}
            <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 ring-1 ring-indigo-100"
              title={a.attachment?.pageCount ? `${a.attachment.pageCount}-page drawing` : undefined}>
              {pageChip(pages)}{a.attachment?.pageCount && pages ? ` of ${a.attachment.pageCount}` : ""}
            </span>
            {showFile && a.attachment && linkToJobcard && canOpenJobcard && (
              <a href={`/api/attachments/file/${a.attachment.id}`} target="_blank" rel="noreferrer" className="inline-flex min-h-6 items-center rounded px-2 py-1 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-indigo-50 hover:text-indigo-700">Open PDF</a>
            )}
            {showFile && a.attachment && !linkToJobcard && canOpenJobcard && <Link href={`/jobcards/${a.attachment.refId}`} className="text-[11px] font-medium text-indigo-600 hover:underline">Open jobcard →</Link>}
          </div>
          <div className="mt-0.5 text-xs text-slate-500">
            {a.assignedBy?.name} → {a.assignedTo?.name}{a.department ? ` · ${a.department.name}` : ""}{a.parentAssignmentId ? " · delegated task" : ""}
            {a.revision && a.revision > 1 ? ` · revision ${a.revision}` : ""}
          </div>
          {a.instructions && <div className="mt-1 flex gap-1 text-[11px] italic text-slate-500"><MessageSquare className="mt-0.5 h-3 w-3 shrink-0" />{a.instructions}</div>}
          {a.completionRemarks && <div className="mt-1 text-[11px] text-emerald-700">Submission: {a.completionRemarks}</div>}
          {!!a.outputs?.length && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-slate-400">Output:</span>
              {a.outputs.map((file) => (
                <a key={file.id} href={`/api/attachments/file/${file.id}`} target="_blank" rel="noreferrer"
                  className="inline-flex items-center gap-0.5 rounded bg-white px-1.5 py-0.5 font-medium text-indigo-700 ring-1 ring-slate-200 hover:bg-indigo-50">
                  <FileText className="h-3 w-3" />{file.filename}
                </a>
              ))}
            </div>
          )}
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
            {isAssignee && a.status === "IN_PROGRESS" && <SmallBtn onClick={() => openForm("submit")} disabled={busy} tone="success"><Send className="h-3 w-3" />Submit for review</SmallBtn>}
            {reviewer && a.status === "SUBMITTED" && <SmallBtn onClick={() => act("approve", { remarks: "Approved" })} disabled={busy} tone="success"><CheckCircle2 className="h-3 w-3" />Approve</SmallBtn>}
            {reviewer && ["SUBMITTED", "COMPLETED"].includes(a.status) && <SmallBtn onClick={() => openForm("rework")} disabled={busy} tone="secondary"><RotateCcw className="h-3 w-3" />Rework</SmallBtn>}
            {isAssigner && a.status === "ASSIGNED" && <SmallBtn onClick={() => act("cancel")} disabled={busy} tone="danger"><XCircle className="h-3 w-3" />Cancel</SmallBtn>}
            {(isAssignee || isAssigner) && a.status !== "CANCELLED" && <SmallBtn onClick={() => openForm("note")} disabled={busy} tone="secondary"><StickyNote className="h-3 w-3" />Note</SmallBtn>}
            {!!a.reviewEvents?.length && <SmallBtn onClick={() => setShowHistory((value) => !value)} tone="secondary"><History className="h-3 w-3" />History</SmallBtn>}
          </div>
        </div>
      </div>
      {mode && (
        <div className="mt-2 ml-auto max-w-xl space-y-1.5 rounded-md bg-slate-50 p-2 ring-1 ring-slate-200">
          <textarea rows={2} required={mode !== "note"} placeholder={placeholder} aria-label={mode === "note" ? "Note" : mode === "rework" ? "Rework reason" : "Submission remarks"}
            value={remark} onChange={(e) => setRemark(e.target.value)} className="w-full rounded border-0 px-2 py-1 text-xs ring-1 ring-slate-200" />
          {mode === "submit" && (
            <label className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
              <Paperclip className="h-3 w-3" />
              <span>Output file (optional): inspection report, photo or marked-up PDF</span>
              <input type="file" accept="application/pdf,image/png,image/jpeg,image/webp" className="text-[11px]"
                onChange={(e) => setOutputFile(e.target.files?.[0] ?? null)} />
            </label>
          )}
          <div className="flex justify-end gap-1.5">
            <SmallBtn onClick={() => { setMode(null); setOutputFile(null); }} tone="secondary">Cancel</SmallBtn>
            <SmallBtn onClick={confirm} tone={mode === "submit" ? "success" : mode === "rework" ? "danger" : "primary"} disabled={busy || !remark.trim()}>
              {mode === "submit" ? (busy && outputFile ? "Uploading…" : "Confirm submission") : mode === "rework" ? "Send for rework" : "Add note"}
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
  return <button type="button" disabled={disabled} onClick={onClick} className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${tones[tone]} ${disabled ? "opacity-50" : ""}`}>{children}</button>;
}
