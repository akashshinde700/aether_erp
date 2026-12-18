"use client";

import { fmtDate } from "@/lib/format";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "./ui";
import { Badge } from "./ui";
import { Paperclip, Eye, Download, Trash2, UserPlus, FileText, Boxes, Puzzle, Wrench } from "lucide-react";

export type AttAssignment = {
  id: number;
  status: string;
  assignedToId: number;
  assignedTo: { id: number; name: string; role: string } | null;
  assignedBy: { id: number; name: string } | null;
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
  createdAt: string | Date;
  assignments: AttAssignment[];
};

export type UserLite = { id: number; name: string; role: string; department?: { id: number; name: string } | null };

const CATS = [
  { key: "ASSEMBLY", label: "Assembly Drawings", icon: FileText },
  { key: "SUBASSEMBLY", label: "Subassembly Drawings", icon: Puzzle },
  { key: "SUBPART", label: "Subpart Drawings", icon: Wrench },
  { key: "GENERAL", label: "Other Files", icon: Boxes },
];

function fmtSize(n: number) {
  if (n > 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n > 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** PDF/attachment gallery for a jobcard, grouped by UTech's four categories. */
export function AttachmentPanel({
  jobcardId, attachments, users, viewer, canUpload,
}: {
  jobcardId: number; attachments: Att[]; users: UserLite[];
  viewer: { id: number; role: string }; canUpload: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<Att | null>(null);
  const [assigning, setAssigning] = useState<Att | null>(null);

  async function upload(category: string, files: FileList | null) {
    if (!files || !files.length) return;
    setBusy(true); setError("");
    try {
      const fd = new FormData();
      fd.set("category", category);
      for (const f of Array.from(files)) fd.append("files", f);
      const res = await fetch(`/api/attachments/JOBCARD/${jobcardId}`, { method: "POST", body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upload failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(a: Att) {
    if (!window.confirm(`Delete "${a.filename}"? Its assignments history will be removed too.`)) return;
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/attachments/file/${a.id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Delete failed");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
      {CATS.map((cat) => {
        const list = attachments.filter((a) => a.category === cat.key);
        const Icon = cat.icon;
        return (
          <div key={cat.key} className="rounded-lg ring-1 ring-slate-200 bg-white">
            <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-2.5">
              <Icon className="h-4 w-4 text-indigo-500" />
              <span className="text-sm font-semibold text-slate-800">{cat.label}</span>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{list.length}</span>
              <div className="ml-auto">
                {canUpload && (
                  <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium ${busy ? "opacity-50" : "bg-indigo-600 text-white hover:bg-indigo-500"}`}>
                    <Paperclip className="h-3.5 w-3.5" /> Upload PDF
                    <input type="file" multiple accept="application/pdf,image/png,image/jpeg,image/webp" className="hidden"
                      disabled={busy}
                      onChange={(e) => { upload(cat.key, e.target.files); e.currentTarget.value = ""; }} />
                  </label>
                )}
              </div>
            </div>
            {list.length === 0 ? (
              <p className="px-4 py-4 text-xs text-slate-400">No {cat.label.toLowerCase()} uploaded yet.</p>
            ) : (
              <div className="grid gap-2 p-3 sm:grid-cols-2">
                {list.map((a) => (
                  <div key={a.id} className="rounded-lg border border-slate-100 bg-slate-50/60 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 truncate text-sm font-medium text-slate-800">
                          <FileText className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                          {a.filename}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">{fmtSize(a.size)} · {fmtDate(a.createdAt)}</div>
                      </div>
                    </div>
                    {a.assignments.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {a.assignments.map((asg) => (
                          <span key={asg.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[10px] ring-1 ring-slate-200">
                            <span className="text-slate-600">{asg.assignedTo?.name}</span>
                            {asg.pageNumbers ? <span className="text-slate-400">p.{JSON.parse(asg.pageNumbers).join(",")}</span> : null}
                            <Badge status={asg.status} />
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                        onClick={() => setViewing(a)}>
                        <Eye className="h-3 w-3" /> View
                      </button>
                      <a className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                        href={`/api/attachments/file/${a.id}?dl=1`} download>
                        <Download className="h-3 w-3" /> Download
                      </a>
                      {["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(viewer.role) && (
                        <button className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100"
                          onClick={() => setAssigning(a)}>
                          <UserPlus className="h-3 w-3" /> Assign
                        </button>
                      )}
                      {canUpload && (
                        <button className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-medium text-rose-600 ring-1 ring-rose-100 hover:bg-rose-50"
                          onClick={() => remove(a)}>
                          <Trash2 className="h-3 w-3" /> Delete
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}

      {viewing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4"
          onClick={(e) => e.target === e.currentTarget && setViewing(null)}>
          <div className="flex h-full max-h-[90vh] w-full max-w-4xl flex-col rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <div className="truncate text-sm font-semibold text-slate-800">{viewing.filename}</div>
              <div className="flex items-center gap-2">
                <a className="text-xs font-medium text-indigo-600 hover:underline" href={`/api/attachments/file/${viewing.id}?dl=1`} download>Download</a>
                <button className="rounded-md p-1 text-slate-400 hover:bg-slate-100" onClick={() => setViewing(null)}>✕</button>
              </div>
            </div>
            <iframe className="flex-1 rounded-b-xl" src={`/api/attachments/file/${viewing.id}`} title={viewing.filename} />
          </div>
        </div>
      )}

      {assigning && (
        <AssignDialog att={assigning} users={users} viewer={viewer} onClose={() => setAssigning(null)}
          onDone={() => { setAssigning(null); router.refresh(); }} />
      )}
    </div>
  );
}

/** Create a drawing assignment: PE → Department Head → Operator chain (server enforces). */
function AssignDialog({ att, users, viewer, onClose, onDone }: {
  att: Att; users: UserLite[]; viewer: { id: number; role: string };
  onClose: () => void; onDone: () => void;
}) {
  // mirror the server's rules in the dropdown (server still validates)
  let candidates = users.filter((u) => u.id !== viewer.id && u.role !== "ADMIN" && u.role !== "MANAGER");
  if (viewer.role === "PROJECT_ENGINEER") candidates = candidates.filter((u) => u.role === "DEPARTMENT_HEAD");
  else if (viewer.role === "DEPARTMENT_HEAD") candidates = candidates.filter((u) => u.role === "OPERATOR" || u.role === "STAFF");

  const [assignedToId, setAssignedToId] = useState("");
  const [instructions, setInstructions] = useState("");
  const [dueDate, setDueDate] = useState("");
  const incoming = att.assignments.filter((a) => a.assignedToId === viewer.id && !["COMPLETED", "CANCELLED"].includes(a.status));
  const initialIncoming = incoming.length === 1 ? incoming[0] : null;
  const [parentAssignmentId, setParentAssignmentId] = useState(initialIncoming ? String(initialIncoming.id) : "");
  const [priority, setPriority] = useState("MEDIUM");
  const [wholeDocument, setWholeDocument] = useState(!initialIncoming?.pageNumbers);
  const [pages, setPages] = useState(initialIncoming?.pageNumbers ? (JSON.parse(initialIncoming.pageNumbers) as number[]).join(", ") : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selectedParent = incoming.find((a) => String(a.id) === parentAssignmentId);
  const canDelegateWholeDocument = viewer.role !== "DEPARTMENT_HEAD" || !selectedParent?.pageNumbers;

  async function submit() {
    setBusy(true); setError("");
    try {
      let pageNumbers: number[] | null = null;
      if (!wholeDocument) {
        const tokens = pages.split(/[,;\s]+/).filter(Boolean);
        if (!tokens.length) throw new Error("Enter page numbers or select the whole PDF.");
        const expanded: number[] = [];
        for (const token of tokens) {
          const match = /^(\d+)(?:-(\d+))?$/.exec(token);
          if (!match) throw new Error(`Invalid page/range "${token}". Use examples like 1, 3-5, 8.`);
          const first = Number(match[1]);
          const last = Number(match[2] || match[1]);
          if (first < 1 || last < first) throw new Error("Page numbers start at 1 and ranges must go forwards.");
          if (last - first > 5000 || expanded.length + last - first + 1 > 5000) throw new Error("Select no more than 5,000 pages at once.");
          for (let p = first; p <= last; p++) expanded.push(p);
        }
        pageNumbers = [...new Set(expanded)].sort((x, y) => x - y);
      }
      const res = await fetch("/api/assignments", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ attachmentId: att.id, assignedToId: Number(assignedToId), instructions, dueDate, priority, pageNumbers, parentAssignmentId: parentAssignmentId ? Number(parentAssignmentId) : null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Assignment failed");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
        <h3 className="text-base font-semibold text-slate-900">Assign drawing</h3>
        <p className="mt-0.5 truncate text-xs text-slate-500">{att.filename}</p>
        {error && <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700 ring-1 ring-rose-200">{error}</p>}
        <div className="mt-4 space-y-3">
          <div>
            <label htmlFor="assign-to" className="mb-1 block text-xs font-medium text-slate-600">Assign to</label>
            <select id="assign-to" className="w-full rounded-md border-0 ring-1 ring-slate-200 px-3 py-2 text-sm" value={assignedToId}
              onChange={(e) => setAssignedToId(e.target.value)}>
              <option value="">Select user…</option>
              {candidates.map((u) => (
                <option key={u.id} value={u.id}>{u.name} · {u.role.replace("_", " ").toLowerCase()}{u.department ? ` (${u.department.name})` : ""}</option>
              ))}
            </select>
            {viewer.role === "PROJECT_ENGINEER" && <p className="mt-1 text-[11px] text-slate-400">Project Engineers hand drawings to a Department Head, who then delegates within the department.</p>}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="assign-due" className="mb-1 block text-xs font-medium text-slate-600">Due date</label>
              <input id="assign-due" type="date" className="w-full rounded-md border-0 ring-1 ring-slate-200 px-3 py-2 text-sm" value={dueDate}
                onChange={(e) => setDueDate(e.target.value)} />
            </div>
            <div>
              <label htmlFor="assign-priority" className="mb-1 block text-xs font-medium text-slate-600">Priority</label>
              <select id="assign-priority" className="w-full rounded-md border-0 ring-1 ring-slate-200 px-3 py-2 text-sm" value={priority}
                onChange={(e) => setPriority(e.target.value)}>
                {["LOW", "MEDIUM", "HIGH", "URGENT"].map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
          </div>
          {viewer.role === "DEPARTMENT_HEAD" && (
            <div>
              <label htmlFor="assign-parent" className="mb-1 block text-xs font-medium text-slate-600">Delegate from incoming assignment</label>
              <select id="assign-parent" className="w-full rounded-md border-0 ring-1 ring-slate-200 px-3 py-2 text-sm" value={parentAssignmentId}
                onChange={(e) => {
                const source = incoming.find((a) => String(a.id) === e.target.value);
                setParentAssignmentId(e.target.value);
                setWholeDocument(!source?.pageNumbers);
                setPages(source?.pageNumbers ? (JSON.parse(source.pageNumbers) as number[]).join(", ") : "");
              }}>
                <option value="">Select source assignment…</option>
                {incoming.map((a) => {
                  const scope = a.pageNumbers ? `pages ${JSON.parse(a.pageNumbers).join(", ")}` : "whole PDF";
                  return <option key={a.id} value={a.id}>{scope} · from {a.assignedBy?.name ?? "—"} · {a.status.replaceAll("_", " ").toLowerCase()}</option>;
                })}
              </select>
              <p className="mt-1 text-[11px] text-slate-400">You can only delegate pages included in the selected assignment from the Project Engineer.</p>
            </div>
          )}
          <div className="rounded-md bg-slate-50 p-3 ring-1 ring-slate-200">
            <div className="text-xs font-medium text-slate-700">What part of the PDF?</div>
            <label className="mt-2 flex items-center gap-2 text-xs text-slate-700">
              <input type="radio" name="assign-scope" checked={wholeDocument} disabled={!canDelegateWholeDocument} onChange={() => setWholeDocument(true)} /> Assign the whole PDF
            </label>
            <label className="mt-2 flex items-center gap-2 text-xs text-slate-700">
              <input type="radio" name="assign-scope" checked={!wholeDocument} onChange={() => setWholeDocument(false)} /> Assign selected pages only
            </label>
            {!wholeDocument && <>
              <input type="text" aria-label="Pages to assign" placeholder="e.g. 1, 3-5, 8" className="mt-2 w-full rounded-md border-0 bg-white ring-1 ring-slate-200 px-3 py-2 text-sm"
                value={pages} onChange={(e) => setPages(e.target.value)} />
              <p className="mt-1 text-[11px] text-slate-500">Use comma-separated pages and ranges. Page numbers start at 1; e.g. 2-4, 7.</p>
            </>}
          </div>
          <div>
            <label htmlFor="assign-notes" className="mb-1 block text-xs font-medium text-slate-600">Instructions</label>
            <textarea id="assign-notes" rows={2} className="w-full rounded-md border-0 ring-1 ring-slate-200 px-3 py-2 text-sm" value={instructions}
              onChange={(e) => setInstructions(e.target.value)} />
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={busy || !assignedToId || (viewer.role === "DEPARTMENT_HEAD" && !parentAssignmentId)}>{busy ? "Assigning…" : "Assign"}</Button>
        </div>
      </div>
    </div>
  );
}
