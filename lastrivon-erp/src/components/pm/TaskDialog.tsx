"use client";

import { useMemo, useState } from "react";
import { Button, Field, Input, Select, Textarea } from "@/components/ui";
import { PRIORITIES, PRIORITY_LABEL, TASK_STATUSES, TASK_STATUS_LABEL, TASK_TRANSITIONS, type TaskStatusKey } from "@/lib/pm";
import { Modal, Note } from "./Modal";
import { errorText, parseNumber, sendJson } from "./api";

export type TaskFormProjectProp = {
  id: number; code: string; name: string;
  phases: { id: number; name: string; completed: boolean }[];
  assignees: { id: number; name: string }[];
  tasks: { id: number; title: string }[];
};

export type TaskEditValues = {
  id: number; projectId: number; phaseId: number | null; title: string; description: string | null; assigneeId: number | null;
  startDate: string | null; dueDate: string | null; plannedHours: number | null; priority: string; status: string; dependsOnId: number | null;
};

/** Create or edit a project task. */
export function TaskDialog({
  projects, initial, fixedProjectId, defaultPhaseId, onClose, onSaved,
}: {
  projects: TaskFormProjectProp[];
  initial?: TaskEditValues | null;
  fixedProjectId?: number;
  defaultPhaseId?: number | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const editing = Boolean(initial);
  const [projectId, setProjectId] = useState(String(initial?.projectId ?? fixedProjectId ?? projects[0]?.id ?? ""));
  const [phaseId, setPhaseId] = useState(initial?.phaseId ? String(initial.phaseId) : defaultPhaseId ? String(defaultPhaseId) : "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [assigneeId, setAssigneeId] = useState(initial?.assigneeId ? String(initial.assigneeId) : "");
  const [startDate, setStartDate] = useState(initial?.startDate ?? "");
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [plannedHours, setPlannedHours] = useState(initial?.plannedHours ? String(initial.plannedHours) : "");
  const [priority, setPriority] = useState(initial?.priority ?? "MEDIUM");
  const [status, setStatus] = useState(initial?.status ?? "TODO");
  const [dependsOnId, setDependsOnId] = useState(initial?.dependsOnId ? String(initial.dependsOnId) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const project = projects.find((p) => String(p.id) === projectId) ?? null;
  const statusChoices = useMemo(() => {
    if (!initial) return ["TODO", "IN_PROGRESS", "BLOCKED", "DONE"] as TaskStatusKey[];
    const from = initial.status as TaskStatusKey;
    return [from, ...(TASK_TRANSITIONS[from] ?? [])].filter((s, i, a) => a.indexOf(s) === i);
  }, [initial]);
  const hours = parseNumber(plannedHours);
  const errors = {
    title: title.trim().length < 2 ? "Give the task a title" : null,
    project: !project ? "Choose the project" : null,
    dueDate: startDate && dueDate && dueDate < startDate ? "The due date can't be before the start date" : null,
    plannedHours: hours !== null && (Number.isNaN(hours) || hours < 0 || hours > 10000) ? "0 to 10,000 hours" : null,
  };
  const invalid = Object.values(errors).some(Boolean);

  async function save() {
    if (invalid || !project) return;
    setBusy(true);
    setError(null);
    const body = {
      projectId: project.id, phaseId: phaseId || null, title: title.trim(), description: description.trim(),
      assigneeId: assigneeId || null, startDate: startDate || null, dueDate: dueDate || null,
      plannedHours: hours, priority, dependsOnId: dependsOnId || null,
      ...(editing ? (status !== initial?.status ? { status } : {}) : { status }),
    };
    try {
      if (initial) await sendJson(`/api/pm-tasks/${initial.id}`, body, "PUT");
      else await sendJson("/api/pm-tasks", body);
      onSaved();
    } catch (e) {
      setError(errorText(e, "Could not save the task"));
      setBusy(false);
    }
  }

  return (
    <Modal open wide title={editing ? `Edit task — ${initial?.title}` : "New task"} subtitle={project ? `${project.code} · ${project.name}` : undefined}
      onClose={() => !busy && onClose()} busy={busy}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={save} disabled={busy || invalid}>{busy ? "Saving…" : editing ? "Save task" : "Create task"}</Button>
        </>
      }>
      <form className="grid grid-cols-1 gap-3 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {!fixedProjectId && !editing && (
          <div className="md:col-span-2">
            <Field label="Project *">
              <Select value={projectId} onChange={(e) => { setProjectId(e.target.value); setPhaseId(""); setAssigneeId(""); setDependsOnId(""); }}>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
              </Select>
            </Field>
          </div>
        )}
        <div className="md:col-span-2">
          <Field label="Title *">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="e.g. Finalise fixture drawing" data-autofocus />
          </Field>
          {errors.title && title.length > 0 && <p className="mt-1 text-xs text-rose-600">{errors.title}</p>}
        </div>
        <Field label="Phase">
          <Select value={phaseId} onChange={(e) => setPhaseId(e.target.value)}>
            <option value="">No phase</option>
            {project?.phases.map((ph) => (
              <option key={ph.id} value={ph.id} disabled={ph.completed && String(ph.id) !== phaseId}>
                {ph.name}{ph.completed ? " (completed)" : ""}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Assignee" hint="Team members who can open project tasks">
          <Select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
            <option value="">Unassigned</option>
            {project?.assignees.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
        </Field>
        <Field label="Start date"><Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /></Field>
        <div>
          <Field label="Due date"><Input type="date" value={dueDate} min={startDate || undefined} onChange={(e) => setDueDate(e.target.value)} /></Field>
          {errors.dueDate && <p className="mt-1 text-xs text-rose-600">{errors.dueDate}</p>}
        </div>
        <div>
          <Field label="Planned hours" hint="Drives the phase progress">
            <Input inputMode="decimal" value={plannedHours} onChange={(e) => setPlannedHours(e.target.value)} placeholder="e.g. 8" />
          </Field>
          {errors.plannedHours && <p className="mt-1 text-xs text-rose-600">Planned hours: {errors.plannedHours}</p>}
        </div>
        <Field label="Priority">
          <Select value={priority} onChange={(e) => setPriority(e.target.value)}>
            {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
          </Select>
        </Field>
        <Field label="Waits for" hint="Can start once this task is done">
          <Select value={dependsOnId} onChange={(e) => setDependsOnId(e.target.value)}>
            <option value="">No predecessor</option>
            {project?.tasks.filter((t) => t.id !== initial?.id).map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </Select>
        </Field>
        <Field label="Status">
          <Select value={status} onChange={(e) => setStatus(e.target.value)}>
            {statusChoices.filter((s) => (TASK_STATUSES as readonly string[]).includes(s)).map((s) => <option key={s} value={s}>{TASK_STATUS_LABEL[s]}</option>)}
          </Select>
        </Field>
        <div className="md:col-span-2">
          <Field label="Description"><Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} /></Field>
        </div>
        {project && project.assignees.length === 0 && (
          <div className="md:col-span-2"><Note tone="warn">Nobody on this team can be assigned yet — add members on the project&apos;s Team tab.</Note></div>
        )}
        {error && <div className="md:col-span-2"><Note tone="error">{error}</Note></div>}
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
      </form>
    </Modal>
  );
}
