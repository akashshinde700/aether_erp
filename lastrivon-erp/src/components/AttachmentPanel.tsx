"use client";

import { fmtDate } from "@/lib/format";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "./ui";
import { Eye, Download, Trash2, UserPlus, FileText, Boxes, Puzzle, Wrench, Layers } from "lucide-react";
import { DrawingUploader, formatBytes } from "./jobcard/DrawingUploader";
import { AssignDrawingDialog } from "./pdf/AssignDrawingDialog";
import { allPages, formatPageRanges, pageChip, pagesFromJson } from "./pdf/pageRanges";

export type AttAssignment = {
  id: number;
  status: string;
  assignedToId: number;
  assignedTo: { id: number; name: string; role: string } | null;
  assignedBy: { id: number; name: string } | null;
  department?: { id: number; name: string } | null;
  dueDate: string | Date | null;
  pageNumbers: string | null;
  parentAssignmentId?: number | null;
  instructions: string | null;
};

export type Att = {
  id: number;
  filename: string;
  category: string;
  mimeType: string;
  size: number;
  pageCount?: number | null;
  createdAt: string | Date;
  assignments: AttAssignment[];
};

export type UserLite = { id: number; name: string; role: string; department?: { id: number; name: string } | null };

const CATS = [
  { key: "ASSEMBLY", label: "Assembly drawings", icon: FileText },
  { key: "SUBASSEMBLY", label: "Sub-assembly drawings", icon: Puzzle },
  { key: "SUBPART", label: "Sub-part drawings", icon: Wrench },
  { key: "GENERAL", label: "Other files", icon: Boxes },
];

const ASSIGNER_ROLES = ["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"];

/** Pages of a drawing no department has been given yet (root assignments only). */
function unassignedPages(att: Att): number[] | null {
  if (!att.pageCount) return null;
  const roots = att.assignments.filter((a) => !a.parentAssignmentId && a.status !== "CANCELLED");
  if (roots.some((a) => !a.pageNumbers)) return [];
  const covered = new Set(roots.flatMap((a) => pagesFromJson(a.pageNumbers) ?? []));
  return allPages(att.pageCount).filter((page) => !covered.has(page));
}

/** Drawing gallery for a jobcard: upload zones, page-aware assignment chips, viewer and the page picker. */
export function AttachmentPanel({
  jobcardId, attachments, viewer, canUpload, canAssign = ASSIGNER_ROLES.includes(viewer.role), maxUploadMb,
}: {
  jobcardId: number;
  attachments: Att[];
  /** Kept for older callers; eligible assignees now come from the server. */
  users?: UserLite[];
  viewer: { id: number; role: string };
  canUpload: boolean;
  canAssign?: boolean;
  maxUploadMb?: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<Att | null>(null);
  const [assigning, setAssigning] = useState<Att | null>(null);

  async function remove(a: Att) {
    if (!window.confirm(`Delete "${a.filename}"? Its assignment history will be removed too.`)) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/attachments/file/${a.id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error || "Delete failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  const showAssign = canAssign && ASSIGNER_ROLES.includes(viewer.role);

  return (
    <div className="space-y-4">
      {canUpload && <DrawingUploader refId={jobcardId} maxUploadMb={maxUploadMb} />}
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {attachments.length === 0 && (
        <p className="rounded-lg bg-slate-50 px-4 py-6 text-center text-sm text-slate-500 ring-1 ring-slate-100">
          {canUpload ? "No drawings yet — drop the assembly PDF above to get started." : "No drawings have been shared with you on this jobcard yet."}
        </p>
      )}
      {CATS.map((cat) => {
        const list = attachments.filter((a) => a.category === cat.key);
        if (!list.length) return null;
        const Icon = cat.icon;
        return (
          <div key={cat.key} className="rounded-lg bg-white ring-1 ring-slate-200">
            <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-2.5">
              <Icon className="h-4 w-4 text-indigo-500" />
              <span className="text-sm font-semibold text-slate-800">{cat.label}</span>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{list.length}</span>
            </div>
            <div className="grid gap-2 p-3 sm:grid-cols-2">
              {list.map((a) => {
                const free = unassignedPages(a);
                const visible = a.assignments.filter((asg) => asg.status !== "CANCELLED");
                return (
                  <div key={a.id} className="rounded-lg border border-slate-100 bg-slate-50/60 p-3">
                    <div className="flex items-start gap-2">
                      <FileText className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-slate-800" title={a.filename}>{a.filename}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-400">
                          <span>{formatBytes(a.size)}</span>
                          {a.pageCount ? <span className="inline-flex items-center gap-0.5"><Layers className="h-3 w-3" />{a.pageCount} page{a.pageCount === 1 ? "" : "s"}</span> : null}
                          <span>{fmtDate(a.createdAt)}</span>
                        </div>
                      </div>
                    </div>
                    {visible.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {visible.map((asg) => (
                          <span key={asg.id} title={asg.instructions ?? undefined}
                            className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[10px] ring-1 ring-slate-200">
                            <span className="font-medium text-slate-700">{asg.assignedTo?.name ?? "—"}</span>
                            {asg.department ? <span className="text-slate-400">{asg.department.name}</span> : null}
                            <span className="rounded bg-indigo-50 px-1 text-indigo-700">{pageChip(pagesFromJson(asg.pageNumbers))}</span>
                            <Badge status={asg.status} />
                          </span>
                        ))}
                      </div>
                    )}
                    {showAssign && free !== null && (viewer.role !== "DEPARTMENT_HEAD") && (
                      <p className={`mt-1.5 text-[10px] ${free.length ? "text-amber-700" : "text-emerald-700"}`}>
                        {free.length ? `Not assigned to any department yet: ${free.length === a.pageCount ? "all pages" : `p. ${formatPageRanges(free)}`}` : "Every page is with a department"}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button type="button" className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                        onClick={() => setViewing(a)}>
                        <Eye className="h-3 w-3" /> View
                      </button>
                      <a className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                        href={`/api/attachments/file/${a.id}?dl=1`} download>
                        <Download className="h-3 w-3" /> Download
                      </a>
                      {showAssign && (
                        <button type="button" className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100"
                          onClick={() => setAssigning(a)}>
                          <UserPlus className="h-3 w-3" /> Assign
                        </button>
                      )}
                      {canUpload && (
                        <button type="button" disabled={busy} className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-rose-600 ring-1 ring-rose-100 hover:bg-rose-50 disabled:opacity-50"
                          onClick={() => remove(a)}>
                          <Trash2 className="h-3 w-3" /> Delete
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {viewing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
          onClick={(e) => e.target === e.currentTarget && setViewing(null)}>
          <div className="flex h-full max-h-[90vh] w-full max-w-5xl flex-col rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
              <div className="truncate text-sm font-semibold text-slate-800">{viewing.filename}</div>
              <div className="flex items-center gap-2">
                {showAssign && (
                  <button type="button" className="rounded-md bg-indigo-600 px-2 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                    onClick={() => { setAssigning(viewing); setViewing(null); }}>Assign pages…</button>
                )}
                <a className="text-xs font-medium text-indigo-600 hover:underline" href={`/api/attachments/file/${viewing.id}?dl=1`} download>Download</a>
                <button type="button" aria-label="Close viewer" className="rounded-md p-1 text-slate-400 hover:bg-slate-100" onClick={() => setViewing(null)}>✕</button>
              </div>
            </div>
            <iframe className="flex-1 rounded-b-xl" src={`/api/attachments/file/${viewing.id}`} title={viewing.filename} />
          </div>
        </div>
      )}

      {assigning && (
        <AssignDrawingDialog attachmentId={assigning.id} filename={assigning.filename}
          onClose={() => setAssigning(null)}
          onDone={() => { setAssigning(null); router.refresh(); }} />
      )}
    </div>
  );
}
