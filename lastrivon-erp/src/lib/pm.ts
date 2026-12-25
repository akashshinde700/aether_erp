/**
 * Project management (job costing): statuses, transitions, progress maths, week helpers, hour rules
 * and budget-vs-actual summaries. Pure and client-safe (no Prisma): shared by the API in
 * src/server/api/pm.ts, the /pm pages and the tests.
 *
 * Not HR: timesheets are project time tracking only (no attendance, leave or payroll).
 */
import { fmtDate, fmtMoney } from "./format";
import { projectStage, type ProjectStage, type ProjectStageInput } from "./projectStageMeta";

/* ───────── statuses ───────── */

export const PROJECT_STATUSES = ["PLANNING", "ACTIVE", "ON_HOLD", "COMPLETED", "CANCELLED"] as const;
export type ProjectStatusKey = (typeof PROJECT_STATUSES)[number];
export const PROJECT_STATUS_LABEL: Record<ProjectStatusKey, string> = {
  PLANNING: "Planning", ACTIVE: "Active", ON_HOLD: "On hold", COMPLETED: "Completed", CANCELLED: "Cancelled",
};
/** A project in one of these statuses can still be edited and booked against. */
export const OPEN_PROJECT_STATUSES: ProjectStatusKey[] = ["PLANNING", "ACTIVE", "ON_HOLD"];

export const PHASE_STATUSES = ["NOT_STARTED", "IN_PROGRESS", "COMPLETED"] as const;
export type PhaseStatusKey = (typeof PHASE_STATUSES)[number];
export const PHASE_STATUS_LABEL: Record<PhaseStatusKey, string> = {
  NOT_STARTED: "Not started", IN_PROGRESS: "In progress", COMPLETED: "Completed",
};

export const TASK_STATUSES = ["TODO", "IN_PROGRESS", "BLOCKED", "DONE", "CANCELLED"] as const;
export type TaskStatusKey = (typeof TASK_STATUSES)[number];
export const TASK_STATUS_LABEL: Record<TaskStatusKey, string> = {
  TODO: "To do", IN_PROGRESS: "In progress", BLOCKED: "Blocked", DONE: "Done", CANCELLED: "Cancelled",
};
export const OPEN_TASK_STATUSES: TaskStatusKey[] = ["TODO", "IN_PROGRESS", "BLOCKED"];
/** Board columns, left to right (cancelled tasks are listed separately). */
export const BOARD_COLUMNS: TaskStatusKey[] = ["TODO", "IN_PROGRESS", "BLOCKED", "DONE"];

export const TIMESHEET_STATUSES = ["DRAFT", "SUBMITTED", "APPROVED", "REJECTED"] as const;
export type TimesheetStatusKey = (typeof TIMESHEET_STATUSES)[number];
export const TIMESHEET_STATUS_LABEL: Record<TimesheetStatusKey, string> = {
  DRAFT: "Draft", SUBMITTED: "Submitted", APPROVED: "Approved", REJECTED: "Rejected",
};
/** The owner may still change these entries (a rejected entry goes back to draft when edited). */
export const EDITABLE_TIMESHEET_STATUSES: TimesheetStatusKey[] = ["DRAFT", "REJECTED"];

export const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
export type PriorityKey = (typeof PRIORITIES)[number];
export const PRIORITY_LABEL: Record<PriorityKey, string> = { LOW: "Low", MEDIUM: "Medium", HIGH: "High", URGENT: "Urgent" };

/** Roles that may be named project manager: they can edit the project and approve its timesheets. */
export const MANAGER_ROLES = ["ADMIN", "MANAGER", "PROJECT_ENGINEER"] as const;
/** Roles that can see project tasks (assignees must be able to open the task they are given). */
export const TASK_ASSIGNEE_ROLES = ["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"] as const;

/** Suggestions for the member "role on this project" field (free text). */
export const MEMBER_ROLE_SUGGESTIONS = [
  "Project manager", "Design engineer", "Production engineer", "Planning engineer", "Site supervisor",
  "Machinist", "Fitter", "Welder", "Quality inspector", "Purchase coordinator", "Commissioning engineer",
];

/* ───────── project transitions ───────── */

export type ProjectStatusAction = "start" | "hold" | "resume" | "complete" | "cancel" | "reopen";
/** Round 3 lifecycle actions: approval (while PLANNING) and the final close of a completed project. */
export type ProjectLifecycleAction = "submit" | "approve" | "reject" | "close";
export type ProjectAction = ProjectStatusAction | ProjectLifecycleAction;
export const PROJECT_ACTIONS: Record<ProjectAction, { label: string; from: ProjectStatusKey[]; to: ProjectStatusKey; adminOnly?: boolean }> = {
  start: { label: "Start project", from: ["PLANNING"], to: "ACTIVE" },
  hold: { label: "Put on hold", from: ["PLANNING", "ACTIVE"], to: "ON_HOLD" },
  resume: { label: "Resume", from: ["ON_HOLD"], to: "ACTIVE" },
  complete: { label: "Complete project", from: ["ACTIVE"], to: "COMPLETED" },
  cancel: { label: "Cancel project", from: ["PLANNING", "ACTIVE", "ON_HOLD"], to: "CANCELLED" },
  reopen: { label: "Reopen", from: ["COMPLETED"], to: "ACTIVE", adminOnly: true },
  // The lifecycle actions keep the status: the stage is derived from the timestamps they set.
  submit: { label: "Submit for approval", from: ["PLANNING"], to: "PLANNING" },
  approve: { label: "Approve", from: ["PLANNING"], to: "PLANNING" },
  reject: { label: "Reject", from: ["PLANNING"], to: "PLANNING" },
  close: { label: "Close project", from: ["COMPLETED"], to: "COMPLETED" },
};
export const PROJECT_ACTION_KEYS = Object.keys(PROJECT_ACTIONS) as ProjectAction[];
/** The round-2 status actions (they change ProjectStatus). */
export const PROJECT_STATUS_ACTION_KEYS: ProjectStatusAction[] = ["start", "hold", "resume", "complete", "cancel", "reopen"];
export const PROJECT_LIFECYCLE_ACTION_KEYS: ProjectLifecycleAction[] = ["submit", "approve", "reject", "close"];

/** Shortest reason accepted by the actions and the baseline revision (trimmed characters). */
export const PROJECT_REASON_MIN = { cancel: 5, reject: 3, revision: 5 } as const;

export function isProjectAction(v: string): v is ProjectAction {
  return (PROJECT_ACTION_KEYS as string[]).includes(v);
}
export function isLifecycleAction(v: string): v is ProjectLifecycleAction {
  return (PROJECT_LIFECYCLE_ACTION_KEYS as string[]).includes(v);
}

/** Status actions offered for a status (role checks are separate; lifecycle actions: projectActionsForStage). */
export function projectActionsFor(status: string): ProjectAction[] {
  return PROJECT_STATUS_ACTION_KEYS.filter((a) => (PROJECT_ACTIONS[a].from as string[]).includes(status));
}

/**
 * Every action that applies in the project's derived stage (role, grant and closure checks are
 * separate). With `approvalRequired` (Company.requireProjectApproval) a project starts only once
 * approved; otherwise approval is optional and "start" stays available while planning.
 */
export function projectActionsForStage(p: ProjectStageInput, opts: { approvalRequired?: boolean } = {}): ProjectAction[] {
  const stage: ProjectStage = projectStage(p);
  const start: ProjectAction[] = opts.approvalRequired ? [] : ["start"];
  switch (stage) {
    case "DRAFT":
    case "REJECTED": return ["submit", ...start, "hold", "cancel"];
    case "PENDING_APPROVAL": return ["approve", "reject", ...start, "hold", "cancel"];
    case "APPROVED": return ["start", "hold", "cancel"];
    case "RUNNING": return ["hold", "complete", "cancel"];
    case "ON_HOLD": return ["resume", "cancel"];
    case "COMPLETED": return ["close", "reopen"];
    default: return []; // CLOSED, CANCELLED
  }
}

export function isProjectOpen(status: string): boolean {
  return (OPEN_PROJECT_STATUSES as string[]).includes(status);
}

/** Planning → Active → Completed; On hold / Cancelled are shown as side states. */
export const PROJECT_STEPS: { status: ProjectStatusKey; label: string }[] = [
  { status: "PLANNING", label: "Planning" },
  { status: "ACTIVE", label: "Active" },
  { status: "COMPLETED", label: "Completed" },
];

/** Round 3 stepper: the derived stages in order (Rejected, On hold and Cancelled are side states). */
export const PROJECT_STAGE_STEPS: { stage: ProjectStage; label: string }[] = [
  { stage: "DRAFT", label: "Draft" },
  { stage: "PENDING_APPROVAL", label: "Pending approval" },
  { stage: "APPROVED", label: "Approved" },
  { stage: "RUNNING", label: "Running" },
  { stage: "COMPLETED", label: "Completed" },
  { stage: "CLOSED", label: "Closed" },
];

/** Budget heads frozen in Project.baselineBudget when the project is approved. */
export type BaselineBudget = {
  material: number; labour: number; other: number; machine: number; overhead: number; total: number; contractValue: number;
};

/** Parse Project.baselineBudget (JSON text); null when missing or unreadable. */
export function parseBaselineBudget(text: string | null | undefined): BaselineBudget | null {
  if (!text) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const num = (k: string) => (Number.isFinite(Number(raw[k])) ? round2(Number(raw[k])) : 0);
    return {
      material: num("material"), labour: num("labour"), other: num("other"), machine: num("machine"), overhead: num("overhead"),
      total: num("total"), contractValue: num("contractValue"),
    };
  } catch {
    return null;
  }
}

/** The end date a project is measured against: the revised end date once the baseline moved, else the planned one. */
export function effectiveEndDate<T extends Date | string | null | undefined>(p: { endDate: T; revisedEndDate?: T | null }): T {
  return (p.revisedEndDate ?? p.endDate) as T;
}

/* ───────── phase transitions ───────── */

export type PhaseAction = "start" | "complete" | "reopen";
export const PHASE_ACTIONS: Record<PhaseAction, { label: string; from: PhaseStatusKey[]; to: PhaseStatusKey }> = {
  start: { label: "Start phase", from: ["NOT_STARTED"], to: "IN_PROGRESS" },
  complete: { label: "Complete phase", from: ["NOT_STARTED", "IN_PROGRESS"], to: "COMPLETED" },
  reopen: { label: "Reopen phase", from: ["COMPLETED"], to: "IN_PROGRESS" },
};
export function isPhaseAction(v: string): v is PhaseAction {
  return v === "start" || v === "complete" || v === "reopen";
}
export function phaseActionsFor(status: string): PhaseAction[] {
  return (Object.keys(PHASE_ACTIONS) as PhaseAction[]).filter((a) => (PHASE_ACTIONS[a].from as string[]).includes(status));
}

/* ───────── task transitions ───────── */

export const TASK_TRANSITIONS: Record<TaskStatusKey, TaskStatusKey[]> = {
  TODO: ["IN_PROGRESS", "BLOCKED", "DONE", "CANCELLED"],
  IN_PROGRESS: ["TODO", "BLOCKED", "DONE", "CANCELLED"],
  BLOCKED: ["TODO", "IN_PROGRESS", "CANCELLED"],
  DONE: ["IN_PROGRESS", "TODO"],
  CANCELLED: ["TODO"],
};

export function isTaskStatus(v: unknown): v is TaskStatusKey {
  return typeof v === "string" && (TASK_STATUSES as readonly string[]).includes(v);
}
export function canMoveTask(from: string, to: string): boolean {
  if (from === to) return true;
  return isTaskStatus(from) && isTaskStatus(to) && TASK_TRANSITIONS[from].includes(to);
}
/** Finish-to-start: a task can only start or finish once its predecessor is done (or cancelled). */
export function needsPredecessorDone(to: string): boolean {
  return to === "IN_PROGRESS" || to === "DONE";
}
export function isTaskOpen(status: string): boolean {
  return (OPEN_TASK_STATUSES as string[]).includes(status);
}
/**
 * Cancelling a task, or restoring a cancelled one, changes the project's scope (cancelled tasks drop
 * out of progress): only task editors may do it, not an assignee who can merely move their own task.
 */
export function isScopeMove(from: string, to: string): boolean {
  return from !== to && (to === "CANCELLED" || from === "CANCELLED");
}
export function taskMoveError(from: string, to: string): string | null {
  if (canMoveTask(from, to)) return null;
  const f = isTaskStatus(from) ? TASK_STATUS_LABEL[from] : from;
  const t = isTaskStatus(to) ? TASK_STATUS_LABEL[to] : to;
  if (from === "BLOCKED" && to === "DONE") return "Unblock the task (move it to In progress) before marking it done";
  return `A task can't move from ${f} to ${t}`;
}

/* ───────── progress ───────── */

export type ProgressTask = { status: string; plannedHours: number | null; phaseId?: number | null };
export type ProgressPhase = { id: number; status: string; progressPct: number | null };
export type ProgressBasis = "hours" | "count" | "manual" | "completed" | "none";
export type Progress = { pct: number; basis: ProgressBasis; done: number; total: number; doneHours: number; totalHours: number };

const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
const hoursOf = (t: ProgressTask) => (t.plannedHours !== null && Number.isFinite(t.plannedHours) && t.plannedHours > 0 ? t.plannedHours : 0);

/**
 * Progress from tasks: done planned hours / total planned hours of the non-cancelled tasks. When no
 * task carries planned hours, the share of done tasks is used instead; no tasks = 0 %.
 */
export function derivedProgress(tasks: ProgressTask[]): Progress {
  const active = tasks.filter((t) => t.status !== "CANCELLED");
  const done = active.filter((t) => t.status === "DONE");
  const totalHours = round2(active.reduce((s, t) => s + hoursOf(t), 0));
  const doneHours = round2(done.reduce((s, t) => s + hoursOf(t), 0));
  if (totalHours > 0) {
    return { pct: clampPct((doneHours / totalHours) * 100), basis: "hours", done: done.length, total: active.length, doneHours, totalHours };
  }
  if (active.length > 0) {
    return { pct: clampPct((done.length / active.length) * 100), basis: "count", done: done.length, total: active.length, doneHours, totalHours };
  }
  return { pct: 0, basis: "none", done: 0, total: 0, doneHours: 0, totalHours: 0 };
}

/** A completed phase is 100 %; a manual percentage wins over the task-derived one. */
export function phaseProgress(phase: { status: string; progressPct: number | null }, tasks: ProgressTask[]): Progress {
  const derived = derivedProgress(tasks);
  if (phase.status === "COMPLETED") return { ...derived, pct: 100, basis: "completed" };
  if (phase.progressPct !== null && phase.progressPct !== undefined && Number.isFinite(phase.progressPct)) {
    return { ...derived, pct: clampPct(phase.progressPct), basis: "manual" };
  }
  return derived;
}

/**
 * Project progress: the phases (plus one bucket for tasks without a phase) averaged, weighted by their
 * planned hours. A phase without planned hours counts as an average phase. Completed project = 100 %.
 */
export function projectProgress(projectStatus: string, phases: ProgressPhase[], tasks: ProgressTask[]): number {
  if (projectStatus === "COMPLETED") return 100;
  const buckets: { pct: number; hours: number }[] = [];
  for (const ph of phases) {
    const own = tasks.filter((t) => t.phaseId === ph.id);
    const p = phaseProgress(ph, own);
    buckets.push({ pct: p.pct, hours: p.totalHours });
  }
  const phaseIds = new Set(phases.map((p) => p.id));
  const loose = tasks.filter((t) => t.phaseId === null || t.phaseId === undefined || !phaseIds.has(t.phaseId));
  if (loose.some((t) => t.status !== "CANCELLED")) {
    const p = derivedProgress(loose);
    buckets.push({ pct: p.pct, hours: p.totalHours });
  }
  if (!buckets.length) return 0;
  const weighted = buckets.filter((b) => b.hours > 0);
  const avgWeight = weighted.length ? weighted.reduce((s, b) => s + b.hours, 0) / weighted.length : 1;
  let num = 0;
  let den = 0;
  for (const b of buckets) {
    const w = b.hours > 0 ? b.hours : avgWeight;
    num += b.pct * w;
    den += w;
  }
  return den > 0 ? clampPct(num / den) : 0;
}

export function progressBasisLabel(basis: ProgressBasis): string {
  switch (basis) {
    case "hours": return "from planned hours of done tasks";
    case "count": return "from the share of done tasks";
    case "manual": return "set manually";
    case "completed": return "phase completed";
    default: return "no tasks yet";
  }
}

/* ───────── dates & weeks (YYYY-MM-DD, stored as UTC midnight of the IST day) ───────── */

export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
export function isoOf(d: Date | string | null | undefined): string {
  if (!d) return "";
  if (typeof d === "string") return d.slice(0, 10);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}
export function dateOfIso(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}
export function addDaysIso(iso: string, days: number): string {
  const d = dateOfIso(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
/** Monday of the week that contains the date. */
export function weekStartIso(iso: string): string {
  const d = dateOfIso(iso);
  const offset = (d.getUTCDay() + 6) % 7; // Mon = 0 … Sun = 6
  d.setUTCDate(d.getUTCDate() - offset);
  return d.toISOString().slice(0, 10);
}
export function weekDaysIso(weekStart: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDaysIso(weekStart, i));
}
export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((dateOfIso(toIso).getTime() - dateOfIso(fromIso).getTime()) / 86_400_000);
}
/** "21 Dec – 27 Dec 2026" */
export function weekLabel(weekStart: string): string {
  const end = addDaysIso(weekStart, 6);
  const a = dateOfIso(weekStart);
  const b = dateOfIso(end);
  const fmt = (d: Date, year: boolean) => d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });
  return `${fmt(a, a.getUTCFullYear() !== b.getUTCFullYear())} – ${fmt(b, true)}`;
}

/* ───────── hours rules ───────── */

export const HOURS_MIN = 0.25;
export const HOURS_MAX = 24;
export const DAY_HOURS_MAX = 24;

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** Why `hours` cannot be booked on one timesheet row (null = fine). */
export function hoursError(hours: number): string | null {
  if (!Number.isFinite(hours)) return "Enter the hours as a number";
  if (hours < HOURS_MIN) return `Book at least ${HOURS_MIN} hours (15 minutes) per entry`;
  if (hours > HOURS_MAX) return `One entry can't be more than ${HOURS_MAX} hours`;
  return null;
}
export function fmtHours(h: number | null | undefined): string {
  const v = Number(h ?? 0);
  return `${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })} h`;
}

/* ───────── overdue / late ───────── */

export function isTaskOverdue(task: { dueDate: Date | string | null; status: string }, todayIso: string): boolean {
  const due = isoOf(task.dueDate);
  return Boolean(due) && due < todayIso && isTaskOpen(task.status);
}
export function isProjectLate(project: { endDate: Date | string | null; status: string }, todayIso: string): boolean {
  const end = isoOf(project.endDate);
  return Boolean(end) && end < todayIso && isProjectOpen(project.status);
}

/* ───────── budget vs actual ───────── */

export type CostKey = "material" | "labour" | "other";
export const COST_LABEL: Record<CostKey, string> = { material: "Material", labour: "Labour", other: "Other" };
export type BudgetRow = { key: CostKey | "total"; label: string; budget: number; actual: number; variance: number; usedPct: number | null; over: boolean };

export function budgetRows(
  budget: { material: number; labour: number; other: number },
  actual: { material: number; labour: number; other: number },
): BudgetRow[] {
  const row = (key: BudgetRow["key"], label: string, b: number, a: number): BudgetRow => ({
    key, label, budget: round2(b), actual: round2(a), variance: round2(b - a),
    usedPct: b > 0 ? Math.round((a / b) * 100) : null, over: b > 0 ? a > b + 0.005 : false,
  });
  const keys: CostKey[] = ["material", "labour", "other"];
  const rows = keys.map((k) => row(k, COST_LABEL[k], budget[k], actual[k]));
  rows.push(row("total", "Total", budget.material + budget.labour + budget.other, actual.material + actual.labour + actual.other));
  return rows;
}

/** Why a project needs attention: actual cost above its total budget, or its end date has passed. */
export function riskReasons(
  p: { status: string; endDate: Date | string | null; totalBudget: number; totalActual: number },
  todayIso: string,
): string[] {
  if (!isProjectOpen(p.status)) return [];
  const out: string[] = [];
  if (p.totalBudget > 0 && p.totalActual > p.totalBudget + 0.005) out.push(`Over budget by ${fmtMoney(p.totalActual - p.totalBudget)}`);
  if (isProjectLate(p, todayIso)) out.push(`End date ${fmtDate(p.endDate)} has passed`);
  return out;
}

/** Health chip text for lists. */
export function healthLabel(reasons: string[], status: string): string {
  if (!isProjectOpen(status)) return PROJECT_STATUS_LABEL[status as ProjectStatusKey] ?? status;
  if (!reasons.length) return status === "ON_HOLD" ? "On hold" : "On track";
  const over = reasons.some((r) => r.startsWith("Over budget"));
  const late = reasons.some((r) => r.startsWith("End date"));
  return over && late ? "Late · over budget" : over ? "Over budget" : "Late";
}

/** Legacy jobcards carry a free-text project number; compare it with a project code loosely. */
export function normalizeProjectNo(v: string | null | undefined): string {
  return String(v ?? "").trim().toUpperCase();
}
