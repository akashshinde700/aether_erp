"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Badge, Button, Field, Select, Textarea } from "./ui";
import { fmtDate } from "@/lib/format";
import { operationRef } from "@/lib/opSequence";
import { OperationEntryPanel } from "./jobcard/OperationEntryPanel";

export type OperationTaskRow = {
  id: number;
  status: string;
  userId: number;
  instructions: string | null;
  submissionRemarks: string | null;
  reviewRemarks: string | null;
  reworkReason: string | null;
  revision: number;
  user: { id: number; name: string; email: string };
  operation: {
    id: number;
    processName: string;
    /** Round 3 · B7: shows the operation ref (OPERATION_TASK_INCLUDE selects it). */
    sequence?: number;
    status: string;
    instructions: string | null;
    departmentId: number | null;
    jobcardId: number;
    jobcard: { id: number; number: string; itemDescription: string; projectEngineerId: number | null; status: string };
    department: { id: number; name: string } | null;
  };
  events?: { id: number; action: string; toStatus: string; remarks: string | null; createdAt: string | Date; actor: { id: number; name: string } }[];
};

export type OperationUser = { id: number; name: string; role: string; departmentId?: number | null; department?: { id: number; name: string } | null };

/**
 * Individual operator start/submit plus independent reviewer approve/rework. `openJobcardIds`
 * (from openableJobcardIds) limits the jobcard links to cards the viewer can open; others show as text.
 */
export function OperationTasksPanel({ tasks, viewerId, canReview = false, showJobcard = false, logOutput = true, openJobcardIds }: {
  tasks: OperationTaskRow[]; viewerId: number; canReview?: boolean; showJobcard?: boolean;
  /** Round 3 · B7: "Log output" on the viewer's own running tasks (off where the page shows it per operation). */
  logOutput?: boolean;
  openJobcardIds?: number[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [remarks, setRemarks] = useState<Record<number, string>>({});
  const [historyFor, setHistoryFor] = useState<number | null>(null);

  async function act(taskId: number, action: "start" | "submit" | "approve" | "rework") {
    setBusy(taskId); setError("");
    try {
      const res = await fetch(`/api/operation-tasks/${taskId}/${action}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ remarks: remarks[taskId] ?? "" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Task action failed");
      setRemarks((current) => ({ ...current, [taskId]: "" }));
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Request failed");
    } finally { setBusy(null); }
  }

  if (!tasks.length) return <p className="px-4 py-5 text-sm text-slate-400">No individual operation tasks yet.</p>;
  return (
    <div className="divide-y divide-slate-100">
      {tasks.map((task) => {
        const own = task.userId === viewerId;
        const closed = ["COMPLETED", "CANCELLED"].includes(task.status) || ["COMPLETED", "CANCELLED"].includes(task.operation.jobcard.status);
        return (
          <div key={task.id} className="space-y-2 px-4 py-3">
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-52 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-slate-800">{task.operation.processName}</span>
                  {typeof task.operation.sequence === "number" && <span className="font-mono text-[10px] text-slate-400">{operationRef(task.operation.jobcard.number, task.operation.sequence)}</span>}
                  <Badge status={task.status} />
                  {task.revision > 1 && <span className="text-[11px] text-slate-400">revision {task.revision}</span>}
                </div>
                <div className="mt-0.5 text-xs text-slate-500">
                  {task.user.name} · {task.operation.department?.name ?? "No department"}
                  {showJobcard && <> · {!openJobcardIds || openJobcardIds.includes(task.operation.jobcardId)
                    ? <Link className="font-medium text-indigo-700 hover:underline" href={`/jobcards/${task.operation.jobcardId}`}>{task.operation.jobcard.number} — {task.operation.jobcard.itemDescription}</Link>
                    : <span className="font-medium text-slate-700">{task.operation.jobcard.number} — {task.operation.jobcard.itemDescription}</span>}</>}
                </div>
                {task.instructions && <p className="mt-1 text-xs text-slate-500">{task.instructions}</p>}
                {task.submissionRemarks && <p className="mt-1 text-xs text-emerald-700">Submitted: {task.submissionRemarks}</p>}
                {task.reviewRemarks && <p className="mt-1 text-xs text-slate-500">Review: {task.reviewRemarks}</p>}
                {task.reworkReason && <p className="mt-1 rounded bg-rose-50 px-2 py-1 text-xs text-rose-700">Rework: {task.reworkReason}</p>}
              </div>
              <div className="flex flex-wrap justify-end gap-1.5">
                {own && !closed && ["NOT_STARTED", "REOPENED"].includes(task.status) && <Button size="sm" disabled={busy === task.id} onClick={() => act(task.id, "start")}>Start</Button>}
                {own && !closed && task.status === "IN_PROGRESS" && <Button size="sm" variant="success" disabled={busy === task.id || !remarks[task.id]?.trim()} onClick={() => act(task.id, "submit")}>Submit for review</Button>}
                {canReview && !own && !closed && task.status === "SUBMITTED" && <Button size="sm" variant="success" disabled={busy === task.id} onClick={() => act(task.id, "approve")}>Approve</Button>}
                {canReview && !own && !closed && ["SUBMITTED", "COMPLETED"].includes(task.status) && <Button size="sm" variant="danger" disabled={busy === task.id || !remarks[task.id]?.trim()} onClick={() => act(task.id, "rework")}>Rework</Button>}
                {!!task.events?.length && <Button size="sm" variant="ghost" onClick={() => setHistoryFor(historyFor === task.id ? null : task.id)}>History</Button>}
              </div>
            </div>
            {((own && task.status === "IN_PROGRESS") || (canReview && !own && ["SUBMITTED", "COMPLETED"].includes(task.status))) && !closed && (
              <input aria-label={`Remarks for operation task ${task.id}`} value={remarks[task.id] ?? ""} onChange={(event) => setRemarks((current) => ({ ...current, [task.id]: event.target.value }))}
                placeholder={task.status === "IN_PROGRESS" ? "Required: work completed / measurements" : "Optional approval note; required for rework"}
                className="w-full rounded-md border-0 px-3 py-2 text-xs ring-1 ring-slate-200 focus:ring-indigo-500" />
            )}
            {logOutput && own && !closed && task.status === "IN_PROGRESS" && <OperationEntryPanel operationId={task.operation.id} />}
            {historyFor === task.id && !!task.events?.length && <div className="rounded-md bg-slate-50 p-2 text-[11px] text-slate-600">
              {task.events.map((event) => <div key={event.id} className="flex flex-wrap gap-2 border-b border-slate-100 py-1 last:border-0"><strong>{event.action}</strong><span>{event.actor.name}</span><span>{fmtDate(event.createdAt)}</span><span className="flex-1">{event.remarks}</span><Badge status={event.toStatus} /></div>)}
            </div>}
          </div>
        );
      })}
      {error && <p className="px-4 py-2 text-xs text-rose-600">{error}</p>}
    </div>
  );
}

/** Assign one operation to several operators; the server rechecks department and jobcard scope. */
export function OperationAssignForm({ jobcardId, operationId, users, departments, fixedDepartmentId }: {
  jobcardId: number; operationId: number; users: OperationUser[]; departments: { id: number; name: string }[]; fixedDepartmentId?: number | null;
}) {
  const router = useRouter();
  const [departmentId, setDepartmentId] = useState(fixedDepartmentId ? String(fixedDepartmentId) : "");
  const [selected, setSelected] = useState<number[]>([]);
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const eligible = users.filter((user) => ["OPERATOR", "STAFF"].includes(user.role) && (!departmentId || user.departmentId === Number(departmentId) || user.department?.id === Number(departmentId)));

  async function assign() {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/jobcards/${jobcardId}/operations/${operationId}/assignees`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ userIds: selected, departmentId: departmentId ? Number(departmentId) : null, instructions }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not assign operation");
      setSelected([]); setInstructions(""); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed"); }
    finally { setBusy(false); }
  }

  return (
    <details className="rounded-lg bg-slate-50 p-3 ring-1 ring-slate-100">
      <summary className="cursor-pointer text-xs font-semibold text-indigo-700">Assign / add operators</summary>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {!fixedDepartmentId && <Field label="Department"><Select value={departmentId} onChange={(event) => { setDepartmentId(event.target.value); setSelected([]); }}><option value="">Select department</option>{departments.map((dept) => <option key={dept.id} value={dept.id}>{dept.name}</option>)}</Select></Field>}
        <Field label="Operators (multiple selection)" className="sm:col-span-2">
          <select multiple size={Math.min(5, Math.max(2, eligible.length))} value={selected.map(String)} onChange={(event) => setSelected(Array.from(event.target.selectedOptions).map((option) => Number(option.value)))} className="w-full rounded-md border-0 bg-white p-2 text-sm ring-1 ring-slate-300">
            {eligible.map((user) => <option key={user.id} value={user.id}>{user.name} · {user.role}</option>)}
          </select>
        </Field>
        <Field label="Instructions" className="sm:col-span-2"><Textarea rows={2} value={instructions} onChange={(event) => setInstructions(event.target.value)} placeholder="Drawing, tolerance, machine and completion notes" /></Field>
      </div>
      <div className="mt-2 flex items-center gap-2"><Button size="sm" disabled={busy || !selected.length || (!fixedDepartmentId && !departmentId)} onClick={assign}>{busy ? "Assigning…" : "Assign selected operators"}</Button>{error && <span className="text-xs text-rose-600">{error}</span>}</div>
    </details>
  );
}
