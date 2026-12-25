"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarDays, Clock, Link2, List, ListChecks, Pencil, Plus, SquareKanban, Trash2, TriangleAlert, User } from "lucide-react";
import { Badge, Button, Input, Select } from "@/components/ui";
import { fmtDate } from "@/lib/format";
import {
  BOARD_COLUMNS, PRIORITY_LABEL, TASK_STATUS_LABEL, TASK_TRANSITIONS, canMoveTask, fmtHours, isScopeMove, taskMoveError,
  type PriorityKey, type TaskStatusKey,
} from "@/lib/pm";
import { ConfirmDialog, Note } from "./Modal";
import { TaskDialog, type TaskFormProjectProp } from "./TaskDialog";
import { errorText, sendJson } from "./api";

export type TaskItem = {
  id: number; title: string; description: string | null; status: string; priority: string;
  projectId: number; projectCode: string; projectName: string;
  phaseId: number | null; phaseName: string | null; assigneeId: number | null; assigneeName: string | null;
  startDate: string | null; dueDate: string | null; plannedHours: number | null; loggedHours: number; overdue: boolean;
  dependsOnId: number | null; dependsOnTitle: string | null; dependsOnStatus: string | null;
  /** canUpdateStatus: move it (editors and the assignee); canCancel: cancel / restore it (editors only). */
  canUpdateStatus: boolean; canEdit: boolean; canCancel: boolean;
};

const COLUMN_TONE: Record<string, string> = {
  TODO: "border-t-slate-400", IN_PROGRESS: "border-t-indigo-500", BLOCKED: "border-t-rose-500", DONE: "border-t-emerald-500",
};

/**
 * Project tasks as a list or a board by status. Task editors can add / edit / delete; assignees can move
 * their own tasks (drag a card to another column, or use its "Move to" menu). Overdue tasks are red.
 */
export function TaskBoard({
  tasks, formProjects, meId, fixedProjectId, showProject = true, initialView = "list",
  initialMine = false, initialOverdue = false, initialProjectId = "", groupByPhase = false, phases = [],
}: {
  tasks: TaskItem[];
  formProjects: TaskFormProjectProp[];
  meId: number;
  fixedProjectId?: number;
  showProject?: boolean;
  initialView?: "list" | "board";
  initialMine?: boolean;
  initialOverdue?: boolean;
  initialProjectId?: string;
  groupByPhase?: boolean;
  phases?: { id: number; name: string }[];
}) {
  const router = useRouter();
  const [view, setView] = useState<"list" | "board">(initialView);
  const [q, setQ] = useState("");
  const [mine, setMine] = useState(initialMine);
  const [overdueOnly, setOverdueOnly] = useState(initialOverdue);
  const [projectFilter, setProjectFilter] = useState(initialProjectId);
  const [statusFilter, setStatusFilter] = useState("OPEN");
  const [showCancelled, setShowCancelled] = useState(false);
  const [dialog, setDialog] = useState<{ task: TaskItem | null; phaseId?: number | null } | null>(null);
  const [deleting, setDeleting] = useState<TaskItem | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const canCreate = formProjects.length > 0 && (!fixedProjectId || formProjects.some((p) => p.id === fixedProjectId));

  const projects = useMemo(() => {
    const m = new Map<number, string>();
    for (const t of tasks) m.set(t.projectId, `${t.projectCode} · ${t.projectName}`);
    return [...m.entries()];
  }, [tasks]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return tasks.filter((t) => {
      if (mine && t.assigneeId !== meId) return false;
      if (overdueOnly && !t.overdue) return false;
      if (projectFilter && String(t.projectId) !== projectFilter) return false;
      if (needle && ![t.title, t.projectCode, t.projectName, t.phaseName, t.assigneeName].some((v) => v?.toLowerCase().includes(needle))) return false;
      return true;
    });
  }, [tasks, q, mine, overdueOnly, projectFilter, meId]);

  const listRows = filtered.filter((t) =>
    statusFilter === "ALL" ? true : statusFilter === "OPEN" ? ["TODO", "IN_PROGRESS", "BLOCKED"].includes(t.status) : t.status === statusFilter);
  const cancelled = filtered.filter((t) => t.status === "CANCELLED");
  const overdueCount = filtered.filter((t) => t.overdue).length;

  async function move(task: TaskItem, to: string) {
    if (to === task.status) return;
    const err = taskMoveError(task.status, to);
    if (err) { setError(err); return; }
    setBusyId(task.id);
    setError(null);
    try {
      await sendJson(`/api/pm-tasks/${task.id}/status`, { status: to });
      router.refresh();
    } catch (e) {
      setError(`${task.title}: ${errorText(e, "Could not move the task")}`);
    } finally {
      setBusyId(null);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusyId(deleting.id);
    setError(null);
    try {
      await sendJson(`/api/pm-tasks/${deleting.id}`, {}, "DELETE");
      setDeleting(null);
      router.refresh();
    } catch (e) {
      setError(errorText(e, "Could not delete the task"));
    } finally {
      setBusyId(null);
    }
  }

  // Cancelling / restoring is left to task editors; an assignee only moves the task along.
  const movesOf = (t: TaskItem) => (TASK_TRANSITIONS[t.status as TaskStatusKey] ?? []).filter((s) => t.canCancel || !isScopeMove(t.status, s));
  const moveMenu = (t: TaskItem) => (movesOf(t).length === 0 ? (
    <Badge status={t.status} label={TASK_STATUS_LABEL[t.status as TaskStatusKey] ?? t.status} />
  ) : (
    <Select aria-label={`Move ${t.title}`} value={t.status} disabled={!t.canUpdateStatus || busyId === t.id}
      onChange={(e) => void move(t, e.target.value)} className="!w-auto !py-1 text-xs">
      <option value={t.status}>{TASK_STATUS_LABEL[t.status as TaskStatusKey] ?? t.status}</option>
      {movesOf(t).map((s) => <option key={s} value={s}>Move to {TASK_STATUS_LABEL[s].toLowerCase()}</option>)}
    </Select>
  ));

  const editButtons = (t: TaskItem) => t.canEdit && (
    <span className="inline-flex">
      <Button size="sm" variant="ghost" className="relative" title="Edit task" onClick={() => { setError(null); setDialog({ task: t }); }}>
        <Pencil className="h-3.5 w-3.5" aria-hidden="true" /><span className="sr-only">Edit {t.title}</span>
      </Button>
      <Button size="sm" variant="ghost" className="relative" title="Delete task" onClick={() => { setError(null); setDeleting(t); }}>
        <Trash2 className="h-3.5 w-3.5 text-rose-600" aria-hidden="true" /><span className="sr-only">Delete {t.title}</span>
      </Button>
    </span>
  );

  const meta = (t: TaskItem) => (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
      {showProject && <Link href={`/pm/projects/${t.projectId}?tab=tasks`} className="font-medium text-indigo-700 hover:underline">{t.projectCode}</Link>}
      {t.phaseName && <span>{t.phaseName}</span>}
      <span className="inline-flex items-center gap-1"><User className="h-3 w-3" aria-hidden="true" />{t.assigneeName ?? "Unassigned"}</span>
      {t.dueDate && (
        <span className={`inline-flex items-center gap-1 ${t.overdue ? "font-semibold text-rose-600" : ""}`}>
          <CalendarDays className="h-3 w-3" aria-hidden="true" />{t.overdue ? "Overdue · " : "Due "}{fmtDate(t.dueDate)}
        </span>
      )}
      {(t.plannedHours || t.loggedHours > 0) && (
        <span className={`inline-flex items-center gap-1 ${t.plannedHours && t.loggedHours > t.plannedHours ? "text-amber-700" : ""}`}>
          <Clock className="h-3 w-3" aria-hidden="true" />{fmtHours(t.loggedHours)}{t.plannedHours ? ` / ${fmtHours(t.plannedHours)}` : ""}
        </span>
      )}
      {t.dependsOnTitle && t.dependsOnStatus !== "DONE" && t.dependsOnStatus !== "CANCELLED" && (
        <span className="inline-flex items-center gap-1 text-amber-700"><Link2 className="h-3 w-3" aria-hidden="true" />Waits for {t.dependsOnTitle}</span>
      )}
    </div>
  );

  const groups: { key: string; label: string; phaseId: number | null; rows: TaskItem[] }[] = groupByPhase
    ? [
      ...phases.map((p) => ({ key: `p${p.id}`, label: p.name, phaseId: p.id as number | null, rows: listRows.filter((t) => t.phaseId === p.id) })),
      { key: "none", label: "No phase", phaseId: null, rows: listRows.filter((t) => !t.phaseId || !phases.some((p) => p.id === t.phaseId)) },
    ].filter((g) => g.rows.length > 0 || (g.phaseId !== null && canCreate))
    : [{ key: "all", label: "", phaseId: null, rows: listRows }];

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-md ring-1 ring-slate-300" role="group" aria-label="View">
          <button type="button" onClick={() => setView("list")} aria-pressed={view === "list"}
            className={`inline-flex items-center gap-1 rounded-l-md px-2.5 py-1.5 text-xs font-medium ${view === "list" ? "bg-indigo-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>
            <List className="h-3.5 w-3.5" aria-hidden="true" /> List
          </button>
          <button type="button" onClick={() => setView("board")} aria-pressed={view === "board"}
            className={`inline-flex items-center gap-1 rounded-r-md px-2.5 py-1.5 text-xs font-medium ${view === "board" ? "bg-indigo-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>
            <SquareKanban className="h-3.5 w-3.5" aria-hidden="true" /> Board
          </button>
        </div>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tasks…" aria-label="Search tasks" className="!w-48 !py-1.5 text-xs" />
        {showProject && projects.length > 1 && (
          <Select value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)} aria-label="Project" className="w-full min-w-0 max-w-full sm:w-auto !py-1.5 text-xs">
            <option value="">All projects</option>
            {projects.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </Select>
        )}
        {view === "list" && (
          <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Status" className="w-full min-w-0 max-w-full sm:w-auto !py-1.5 text-xs">
            <option value="OPEN">Open tasks</option>
            <option value="ALL">All statuses</option>
            {(["TODO", "IN_PROGRESS", "BLOCKED", "DONE", "CANCELLED"] as TaskStatusKey[]).map((s) => <option key={s} value={s}>{TASK_STATUS_LABEL[s]}</option>)}
          </Select>
        )}
        <button type="button" onClick={() => setMine(!mine)} aria-pressed={mine}
          className={`rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset ${mine ? "bg-indigo-50 text-indigo-700 ring-indigo-200" : "bg-white text-slate-600 ring-slate-300"}`}>
          Assigned to me
        </button>
        <button type="button" onClick={() => setOverdueOnly(!overdueOnly)} aria-pressed={overdueOnly}
          className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset ${overdueOnly ? "bg-rose-50 text-rose-700 ring-rose-200" : "bg-white text-slate-600 ring-slate-300"}`}>
          <TriangleAlert className="h-3 w-3" aria-hidden="true" /> Overdue{overdueCount ? ` (${overdueCount})` : ""}
        </button>
        <span className="flex-1" />
        {canCreate && (
          <Button size="sm" onClick={() => { setError(null); setDialog({ task: null }); }}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> New task
          </Button>
        )}
      </div>

      {error && <div className="mb-3"><Note tone="error">{error}</Note></div>}

      {tasks.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 p-8 text-center">
          <ListChecks className="mx-auto h-6 w-6 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No tasks yet</p>
          <p className="mt-0.5 text-xs text-slate-500">Break the work down into tasks with an assignee, due date and planned hours.</p>
          {canCreate && <div className="mt-3"><Button size="sm" onClick={() => setDialog({ task: null })}><Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add the first task</Button></div>}
        </div>
      ) : view === "board" ? (
        <div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
            {BOARD_COLUMNS.map((col) => {
              const cards = filtered.filter((t) => t.status === col);
              const dragged = dragId ? tasks.find((t) => t.id === dragId) : null;
              const droppable = dragged ? canMoveTask(dragged.status, col) && dragged.status !== col : false;
              return (
                <section key={col} aria-label={TASK_STATUS_LABEL[col]}
                  onDragOver={(e) => { if (droppable) e.preventDefault(); }}
                  onDrop={(e) => { e.preventDefault(); if (dragged && droppable) void move(dragged, col); setDragId(null); }}
                  className={`flex min-h-[160px] flex-col rounded-xl border-t-4 bg-slate-50 p-2 ring-1 ring-slate-200 ${COLUMN_TONE[col]} ${droppable ? "ring-2 ring-indigo-300" : ""}`}>
                  <h3 className="mb-2 flex items-center justify-between px-1 text-xs font-semibold uppercase tracking-wide text-slate-600">
                    {TASK_STATUS_LABEL[col]} <span className="rounded-full bg-white px-2 py-0.5 text-[11px] text-slate-500 ring-1 ring-slate-200">{cards.length}</span>
                  </h3>
                  <ul className="space-y-2">
                    {cards.map((t) => (
                      <li key={t.id} draggable={t.canUpdateStatus} onDragStart={() => setDragId(t.id)} onDragEnd={() => setDragId(null)}
                        className={`rounded-lg bg-white p-2.5 shadow-sm ring-1 ${t.overdue ? "ring-rose-300" : "ring-slate-200"} ${t.canUpdateStatus ? "cursor-grab" : ""} ${busyId === t.id ? "opacity-60" : ""}`}>
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-sm font-medium text-slate-800">{t.title}</span>
                          {(t.priority === "HIGH" || t.priority === "URGENT") && <Badge status={t.priority} label={PRIORITY_LABEL[t.priority as PriorityKey]} />}
                        </div>
                        {meta(t)}
                        {(t.canUpdateStatus || t.canEdit) && (
                          <div className="mt-2 flex items-center justify-between gap-1">
                            {t.canUpdateStatus ? moveMenu(t) : <span />}
                            {editButtons(t)}
                          </div>
                        )}
                      </li>
                    ))}
                    {!cards.length && <li className="px-1 py-4 text-center text-xs text-slate-400">No tasks</li>}
                  </ul>
                </section>
              );
            })}
          </div>
          {cancelled.length > 0 && (
            <div className="mt-3 text-xs text-slate-500">
              <button type="button" className="font-medium text-indigo-700 hover:underline" onClick={() => setShowCancelled(!showCancelled)}>
                {showCancelled ? "Hide" : "Show"} cancelled tasks ({cancelled.length})
              </button>
              {showCancelled && (
                <ul className="mt-2 space-y-1">
                  {cancelled.map((t) => (
                    <li key={t.id} className="flex items-center justify-between gap-2 rounded bg-white px-2 py-1 ring-1 ring-slate-200">
                      <span className="line-through">{t.title}</span>
                      {t.canUpdateStatus && t.canCancel && <Button size="sm" variant="ghost" onClick={() => void move(t, "TODO")}>Restore</Button>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((g) => (
            <div key={g.key}>
              {g.label && (
                <div className="mb-1 flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{g.label} <span className="font-normal">· {g.rows.length}</span></h3>
                  {canCreate && g.phaseId !== null && (
                    <Button size="sm" variant="ghost" onClick={() => setDialog({ task: null, phaseId: g.phaseId })}>
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Task
                    </Button>
                  )}
                </div>
              )}
              {g.rows.length === 0 ? (
                <p className="rounded-lg bg-slate-50 px-3 py-3 text-xs text-slate-500">
                  {listRows.length === 0 && tasks.length > 0 ? "No tasks match these filters." : "No tasks in this phase yet."}
                </p>
              ) : (
                <ul className="divide-y divide-slate-100 rounded-lg bg-white ring-1 ring-slate-200">
                  {g.rows.map((t) => (
                    <li key={t.id} className={`flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 ${t.overdue ? "bg-rose-50/60" : ""} ${busyId === t.id ? "opacity-60" : ""}`}>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`text-sm font-medium ${t.status === "DONE" || t.status === "CANCELLED" ? "text-slate-500 line-through decoration-slate-300" : "text-slate-800"}`}>{t.title}</span>
                          {t.priority !== "MEDIUM" && <Badge status={t.priority} label={PRIORITY_LABEL[t.priority as PriorityKey]} />}
                          {t.overdue && <span className="text-[11px] font-semibold uppercase text-rose-600">Overdue</span>}
                        </div>
                        {meta(t)}
                      </div>
                      <div className="flex items-center gap-1">
                        {t.canUpdateStatus ? moveMenu(t) : <Badge status={t.status} label={TASK_STATUS_LABEL[t.status as TaskStatusKey]} />}
                        {editButtons(t)}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
          {listRows.length === 0 && !groupByPhase && <p className="text-center text-xs text-slate-500">No tasks match these filters.</p>}
        </div>
      )}

      {dialog && (
        <TaskDialog projects={formProjects} fixedProjectId={fixedProjectId} defaultPhaseId={dialog.phaseId ?? null}
          initial={dialog.task ? {
            id: dialog.task.id, projectId: dialog.task.projectId, phaseId: dialog.task.phaseId, title: dialog.task.title,
            description: dialog.task.description, assigneeId: dialog.task.assigneeId, startDate: dialog.task.startDate,
            dueDate: dialog.task.dueDate, plannedHours: dialog.task.plannedHours, priority: dialog.task.priority,
            status: dialog.task.status, dependsOnId: dialog.task.dependsOnId,
          } : null}
          onClose={() => setDialog(null)} onSaved={() => { setDialog(null); router.refresh(); }} />
      )}
      {deleting && (
        <ConfirmDialog open title={`Delete task "${deleting.title}"?`}
          message="Tasks with booked hours can't be deleted — cancel them instead."
          confirmLabel="Delete task" tone="danger" busy={busyId === deleting.id} error={error}
          onConfirm={remove} onClose={() => setDeleting(null)} />
      )}
    </div>
  );
}
