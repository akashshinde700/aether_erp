import type { JobcardStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, HttpError, ok, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { nextNumber } from "@/lib/numbering";
import { notifyUsers } from "@/lib/notify";
import { parseBody } from "@/lib/validation";
import { fmtDate, todayISO } from "@/lib/format";
import { jobcardWhereForUser } from "@/lib/scoping";
import { getControls } from "@/lib/controls";
import { assertGrant, grantHolders, hasGrant } from "@/lib/grants";
import { PROJECT_STAGE_LABELS, projectForSalesOrder, projectStage, startProjectTx } from "@/lib/projectGate";
import { assertClosureEligible, closureEligibility, projectLinkedDocuments, type ClosureEligibility, type LinkedDocSection } from "@/lib/projectClosure";
import { diffFields, parseAuditDetails } from "@/lib/auditTrail";
import { RES_REF, releaseFor } from "@/lib/reservations";
import { OPEN_MR_STATUSES, cancelRequirement, cancelRequirementsForJobcard } from "@/lib/materialRequirements";
import { cancelBlocker } from "@/server/api/workOrders";
import { costingScope } from "@/lib/projectCost";
import {
  DAY_HOURS_MAX, EDITABLE_TIMESHEET_STATUSES, MANAGER_ROLES, OPEN_TASK_STATUSES, PHASE_ACTIONS, PRIORITIES, PROJECT_ACTIONS,
  PROJECT_STATUS_LABEL, TASK_ASSIGNEE_ROLES, TASK_STATUSES, TASK_STATUS_LABEL, TIMESHEET_STATUS_LABEL, WEEKDAY_LABELS,
  addDaysIso, budgetRows, canMoveTask, dateOfIso, derivedProgress, fmtHours, healthLabel, hoursError, isIsoDate, isPhaseAction,
  isProjectAction, isProjectOpen, isScopeMove, isTaskOpen, isTaskOverdue, isoOf, needsPredecessorDone, normalizeProjectNo, phaseProgress,
  projectProgress, riskReasons, round2, taskMoveError, weekDaysIso, weekStartIso,
  PROJECT_REASON_MIN, effectiveEndDate, isLifecycleAction, parseBaselineBudget, projectActionsForStage,
  type BudgetRow, type ProgressBasis, type ProjectAction, type ProjectLifecycleAction, type ProjectStatusKey, type TaskStatusKey,
} from "@/lib/pm";

/*
 * Project management for job costing (module "pm": projects, phases, tasks, members; module
 * "timesheets": project time entries). Actual cost of a project =
 *   labour   APPROVED timesheet hours × the cost rate copied from ProjectMember when the entry was made
 *            (hours booked while the person had no rate yet take the first rate set, at the latest on approval)
 *   material stock issued to its jobcards at the item valuation rate: issue slips (store → bay, less
 *            what came back) + production-batch consumption straight from a store (not from the bay,
 *            which the issue slip already counted)
 *   other    expenses booked to the project (amount before input GST, which is recoverable)
 * Jobcards belong to a project through Jobcard.projectId, or (legacy) when their free-text
 * projectNumber equals the project code.
 * Not HR: no attendance, leave or payroll; hours only cost projects.
 */

type Tx = Prisma.TransactionClient;

function fail(message: string, status = 422): never {
  throw new HttpError(message, status);
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/* ───────── input helpers ───────── */

const str = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null ? "" : String(v).trim()))
  .refine((v) => v === undefined || v.length <= max, { message: `must be at most ${max} characters` });

const ref = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, { message: "is not a valid id" });

const money = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    if (v === null || String(v).trim() === "") return null;
    return Number(String(v).replace(/,/g, ""));
  })
  .refine((v) => v === undefined || v === null || (Number.isFinite(v) && v >= 0 && v < 1e11), { message: "must be a non-negative amount" });

const day = z.union([z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v.trim() === "" ? null : v.trim().slice(0, 10)))
  .refine((v) => v === undefined || v === null || isIsoDate(v), { message: "must be a date (YYYY-MM-DD)" });

const flag = z.union([z.boolean(), z.string(), z.number()]).optional()
  .transform((v) => (v === undefined ? undefined : v === true || v === 1 || v === "1" || v === "true" || v === "on" || v === "yes"));

const numberish = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    if (v === null || String(v).trim() === "") return null;
    return Number(String(v).replace(/,/g, ""));
  })
  .refine((v) => v === undefined || v === null || Number.isFinite(v), { message: "must be a number" });

const idList = z.array(z.union([z.number(), z.string()])).max(500).optional()
  .transform((v) => [...new Set((v ?? []).map((x) => posInt(x)).filter((x): x is number => x !== null))]);

const nullIfEmpty = (v: string | undefined): string | null | undefined => (v === undefined ? undefined : v === "" ? null : v);
const dateOrNull = (v: string | null | undefined): Date | null | undefined => (v === undefined ? undefined : v === null ? null : dateOfIso(v));

/* ───────── access ───────── */

const PROJECT_REF = { id: true, code: true, name: true, status: true, managerId: true, createdById: true, closedAt: true } as const;
export type ProjectRef = {
  id: number; code: string; name: string; status: string; managerId: number | null; createdById: number | null;
  /** Round 3: set once a completed project is closed (frozen for good). */
  closedAt?: Date | null;
};

export function isPmAdmin(user: Pick<SessionUser, "role">): boolean {
  return user.role === "ADMIN" || user.role === "MANAGER";
}

/** Edit the project, its plan, team and links: Admin / Manager, or a pm writer who manages or created it. */
export function canManageProject(user: SessionUser, p: { managerId: number | null; createdById: number | null }): boolean {
  if (isPmAdmin(user)) return true;
  return can(user.role, "pm", "write") && (p.managerId === user.id || p.createdById === user.id);
}

/** Approve or reject the project's timesheets: Admin / Manager, or the project manager. */
export function canApproveProjectTime(user: SessionUser, p: { managerId: number | null }): boolean {
  return isPmAdmin(user) || (p.managerId !== null && p.managerId === user.id);
}

async function projectRef(id: number, db: DbClient): Promise<ProjectRef> {
  const p = await db.project.findUnique({ where: { id }, select: PROJECT_REF });
  if (!p) fail("Project not found", 404);
  return p;
}

function assertManage(user: SessionUser, p: ProjectRef) {
  if (!canManageProject(user, p)) {
    fail("Only the project manager, the person who created the project, or an Admin / Manager can change this project", 403);
  }
}

function assertOpen(p: Pick<ProjectRef, "code" | "status" | "closedAt">) {
  if (isProjectOpen(p.status)) return;
  if (p.closedAt) fail(`${p.code} is closed and can no longer be changed`, 409);
  fail(p.status === "COMPLETED" ? `${p.code} is completed — reopen it to make changes` : `${p.code} is cancelled and can no longer be changed`, 409);
}

async function isMember(projectId: number, userId: number, db: DbClient): Promise<boolean> {
  return (await db.projectMember.count({ where: { projectId, userId } })) > 0;
}

/** Create, edit and delete tasks: project managers, plus pm writers on the team. */
export async function canEditTasks(user: SessionUser, p: ProjectRef, db: DbClient = prisma): Promise<boolean> {
  if (canManageProject(user, p)) return true;
  return can(user.role, "pm", "write") && (await isMember(p.id, user.id, db));
}

async function assertTaskEditor(user: SessionUser, p: ProjectRef, db: DbClient) {
  if (!(await canEditTasks(user, p, db))) {
    fail("Only the project manager or a team member with project edit rights can change its tasks", 403);
  }
}

async function activeInternalUser(id: number, db: DbClient) {
  const u = await db.user.findUnique({ where: { id }, select: { id: true, name: true, role: true, isActive: true } });
  if (!u || !u.isActive || u.role === "VENDOR") return null;
  return u;
}

async function assertManagerUser(id: number, db: DbClient) {
  const u = await activeInternalUser(id, db);
  if (!u) fail("The project manager must be an active internal user");
  if (!(MANAGER_ROLES as readonly string[]).includes(u.role)) {
    fail(`${u.name} can't manage projects — choose an Admin, Manager or Project Engineer`);
  }
  return u;
}

async function assertCustomer(id: number, db: DbClient) {
  const party = await db.party.findUnique({ where: { id }, select: { id: true, name: true, type: true, isActive: true } });
  if (!party) fail("Customer not found", 422);
  if (party.type === "SUPPLIER") fail(`${party.name} is a supplier — pick a customer for the project`);
  if (!party.isActive) fail(`${party.name} is inactive`);
  return party;
}

async function salesOrderOf(id: number, db: DbClient) {
  const so = await db.salesOrder.findUnique({
    where: { id },
    select: { id: true, number: true, partyId: true, status: true, subtotal: true, date: true, deliveryDate: true, party: { select: { name: true } } },
  });
  if (!so) fail("Sales order not found", 422);
  return so;
}

/** Make sure the user is on the team (managers are members so their own hours are costed). */
async function ensureMember(projectId: number, userId: number, role: string, db: DbClient) {
  await db.projectMember.upsert({
    where: { projectId_userId: { projectId, userId } },
    update: {},
    create: { projectId, userId, role, costRatePerHour: 0 },
  });
}

const NOTE_MAX = 4000;

/** Append a dated note (hold / cancel reason) to the description; when it is full the existing text is shortened (marked "…"), never the new note. */
function appendNote(existing: string | null, note: string): string {
  const base = (existing ?? "").trim();
  const text = note.slice(0, NOTE_MAX);
  if (!base) return text;
  if (base.length + 2 + text.length <= NOTE_MAX) return `${base}\n\n${text}`;
  const keep = NOTE_MAX - text.length - 3; // "…" + blank line
  return keep > 0 ? `${base.slice(0, keep)}…\n\n${text}` : text;
}

/** A member's cost rate counts only when it is set (0 / null = not set yet). */
const isRateSet = (rate: number | null | undefined): rate is number => rate !== null && rate !== undefined && Number.isFinite(rate) && rate > 0;

/* ───────── projects ───────── */

const projectSchema = z.object({
  name: str(160), partyId: ref, managerId: ref, salesOrderId: ref, location: str(160),
  startDate: day, endDate: day, revisedEndDate: day, priority: z.enum(PRIORITIES).optional(),
  contractValue: money, budgetMaterial: money, budgetLabour: money, budgetOther: money, budgetMachine: money, budgetOverhead: money,
  description: str(4000), status: z.enum(["PLANNING", "ACTIVE"]).optional(),
  // Assigned on create and never changed: an update that names another code is refused.
  code: str(40),
  // Why the budget, contract or end date of an approved (baseline-locked) project moves.
  reason: str(500),
});

/** Sales-order statuses a project can be raised on (under requireProjectApproval, and always from /from-sales-order). */
export const PROJECT_SO_STATUSES = ["CONFIRMED", "PROCESSING", "DISPATCHED"] as const;
const SO_STATUS_WORD: Record<string, string> = {
  DRAFT: "still a draft", CONFIRMED: "confirmed", PROCESSING: "processing", DISPATCHED: "dispatched", COMPLETED: "completed", CANCELLED: "cancelled",
};

function soStatusError(so: { number: string; status: string }): string {
  return `Sales order ${so.number} is ${SO_STATUS_WORD[so.status] ?? so.status.toLowerCase()} — a project can only be raised on a confirmed, processing or dispatched order`;
}

/**
 * One sales order carries one non-cancelled project (409 naming it); with `requireLive` the order
 * must be confirmed, processing or dispatched (422).
 */
async function assertSalesOrderLinkable(so: { id: number; number: string; status: string }, projectId: number | null, db: DbClient, requireLive: boolean) {
  if (requireLive && !(PROJECT_SO_STATUSES as readonly string[]).includes(so.status)) fail(soStatusError(so));
  const other = await db.project.findFirst({
    where: { salesOrderId: so.id, status: { not: "CANCELLED" }, ...(projectId ? { id: { not: projectId } } : {}) },
    orderBy: { id: "asc" },
    select: { code: true },
  });
  if (other) fail(`Sales order ${so.number} already has project ${other.code} — one sales order carries one project`, 409);
}

export async function createProject(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(projectSchema, body);
  if (!d.name || d.name.length < 3) fail("Give the project a name (at least 3 characters)");
  if (d.startDate && d.endDate && d.endDate < d.startDate) fail("The end date can't be before the start date");
  if (d.revisedEndDate) fail("A revised end date is set once the project is approved — give the planned end date instead");
  const status = d.status ?? "PLANNING";
  const row = await prisma.$transaction(async (tx) => {
    const controls = await getControls(tx);
    if (status === "ACTIVE" && controls.requireProjectApproval) {
      fail("Projects need approval before they start — create the project in planning and submit it for approval");
    }
    const so = d.salesOrderId ? await salesOrderOf(d.salesOrderId, tx) : null;
    if (so?.status === "CANCELLED") fail(`Sales order ${so.number} is cancelled`);
    const partyId = d.partyId ?? so?.partyId ?? null;
    if (so && partyId && so.partyId !== partyId) fail(`Sales order ${so.number} belongs to ${so.party.name}, not to the selected customer`);
    if (partyId) await assertCustomer(partyId, tx);
    // Round 3: one project per order (always); a live order only while project approval is required.
    if (so) await assertSalesOrderLinkable(so, null, tx, controls.requireProjectApproval);
    const managerId = d.managerId === undefined ? ((MANAGER_ROLES as readonly string[]).includes(user.role) ? user.id : null) : d.managerId;
    if (managerId) await assertManagerUser(managerId, tx);
    const code = await nextNumber("PRJ", tx);
    const created = await tx.project.create({
      data: {
        code,
        name: d.name!,
        partyId,
        managerId,
        salesOrderId: so?.id ?? null,
        location: d.location || null,
        startDate: d.startDate ? dateOfIso(d.startDate) : status === "ACTIVE" ? dateOfIso(todayISO()) : null,
        endDate: d.endDate ? dateOfIso(d.endDate) : null,
        status,
        startedAt: status === "ACTIVE" ? new Date() : null,
        priority: d.priority ?? "MEDIUM",
        contractValue: round2(d.contractValue ?? (so ? Number(so.subtotal) : 0)),
        budgetMaterial: round2(d.budgetMaterial ?? 0),
        budgetLabour: round2(d.budgetLabour ?? 0),
        budgetOther: round2(d.budgetOther ?? 0),
        budgetMachine: round2(d.budgetMachine ?? 0),
        budgetOverhead: round2(d.budgetOverhead ?? 0),
        description: d.description || null,
        createdById: user.id,
      },
    });
    if (managerId) await ensureMember(created.id, managerId, "Project manager", tx);
    await audit(user.email, "CREATE", "Project", created.id, tx, {
      userId: user.id,
      details: { code, status, salesOrder: so?.number ?? null, partyId, managerId, contractValue: round2(Number(created.contractValue)) },
    });
    return created;
  });
  if (row.managerId && row.managerId !== user.id) {
    await notifyUsers([row.managerId], { type: "ASSIGNMENT", title: `You are the project manager of ${row.code}`, body: row.name, link: `/pm/projects/${row.id}` });
  }
  return ok({ id: row.id, code: row.code }, 201);
}

/** Fields of an approved (baseline-locked) project that change only with a reason; audited as REVISE. */
const REVISION_FIELDS: Record<string, string> = {
  partyId: "customer", salesOrderId: "sales order", contractValue: "contract value", budgetMaterial: "material budget",
  budgetLabour: "labour budget", budgetOther: "other budget", budgetMachine: "machine budget", budgetOverhead: "overhead budget",
  revisedEndDate: "revised end date",
};
/** The plan an approver decides on: frozen while the project waits for approval. */
const PLAN_FIELDS: Record<string, string> = { ...REVISION_FIELDS, startDate: "start date", endDate: "end date" };
/** Fields whose before → after diff goes into the UPDATE / REVISE audit row (revision history). */
const PROJECT_AUDIT_FIELDS = [
  "name", "partyId", "managerId", "salesOrderId", "location", "startDate", "endDate", "revisedEndDate", "priority", "contractValue",
  "budgetMaterial", "budgetLabour", "budgetOther", "budgetMachine", "budgetOverhead", "description",
] as const;

export async function updateProject(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (body.status !== undefined) fail("Change the status with the project actions (start, hold, complete, cancel)", 400);
  const d = parseBody(projectSchema, body);
  if (d.name !== undefined && d.name.length < 3) fail("Give the project a name (at least 3 characters)");
  const result = await prisma.$transaction(async (tx) => {
    const p = await tx.project.findUnique({ where: { id } });
    if (!p) fail("Project not found", 404);
    assertManage(user, p);
    assertOpen(p);
    if (d.code && d.code !== p.code) fail(`The project code ${p.code} can't be changed`);
    const locked = p.baselineLockedAt !== null;
    const start = d.startDate === undefined ? isoOf(p.startDate) || null : d.startDate;
    const end = d.endDate === undefined ? isoOf(p.endDate) || null : d.endDate;
    if (locked) {
      // After approval the planned dates are the baseline: the end moves through revisedEndDate.
      if (d.startDate !== undefined && (d.startDate ?? "") !== isoOf(p.startDate)) {
        fail(`${p.code} is approved and its baseline is locked — the start date can't change`);
      }
      if (d.endDate !== undefined && (d.endDate ?? "") !== isoOf(p.endDate)) {
        fail(`${p.code} is approved and its baseline is locked — set a revised end date with a reason instead of changing the end date`);
      }
      const revisedEnd = d.revisedEndDate === undefined ? isoOf(p.revisedEndDate) || null : d.revisedEndDate;
      if (revisedEnd && start && revisedEnd < start) fail("The revised end date can't be before the start date");
    } else {
      if (start && end && end < start) fail("The end date can't be before the start date");
      if (d.revisedEndDate !== undefined && (d.revisedEndDate ?? "") !== isoOf(p.revisedEndDate)) {
        fail("A revised end date is set once the project is approved — change the end date instead");
      }
    }
    const controls = await getControls(tx);
    const salesOrderId = d.salesOrderId === undefined ? p.salesOrderId : d.salesOrderId;
    let partyId = d.partyId === undefined ? p.partyId : d.partyId;
    const so = salesOrderId ? await salesOrderOf(salesOrderId, tx) : null;
    if (so && salesOrderId !== p.salesOrderId && so.status === "CANCELLED") fail(`Sales order ${so.number} is cancelled`);
    if (so && !partyId) partyId = so.partyId;
    if (so && partyId && so.partyId !== partyId) fail(`Sales order ${so.number} belongs to ${so.party.name}, not to the selected customer`);
    if (partyId && partyId !== p.partyId) await assertCustomer(partyId, tx);
    if (so && salesOrderId !== p.salesOrderId) await assertSalesOrderLinkable(so, id, tx, controls.requireProjectApproval);
    const managerId = d.managerId === undefined ? p.managerId : d.managerId;
    if (managerId && managerId !== p.managerId) await assertManagerUser(managerId, tx);
    const amount = (v: number | null | undefined) => (v === undefined ? undefined : round2(v ?? 0));
    const data: Prisma.ProjectUncheckedUpdateInput = {
      name: d.name,
      partyId,
      managerId,
      salesOrderId,
      location: nullIfEmpty(d.location),
      startDate: dateOrNull(d.startDate),
      endDate: dateOrNull(d.endDate),
      revisedEndDate: locked ? dateOrNull(d.revisedEndDate) : undefined,
      priority: d.priority,
      contractValue: amount(d.contractValue),
      budgetMaterial: amount(d.budgetMaterial),
      budgetLabour: amount(d.budgetLabour),
      budgetOther: amount(d.budgetOther),
      budgetMachine: amount(d.budgetMachine),
      budgetOverhead: amount(d.budgetOverhead),
      description: nullIfEmpty(d.description),
    };
    const changes = diffFields(p, data, PROJECT_AUDIT_FIELDS);
    // While it waits for approval the plan is what the approver decides on: the dates, budgets,
    // contract, customer and order stay as submitted (reject it, change it, submit it again).
    if (!locked && projectStage(p) === "PENDING_APPROVAL") {
      const planned = Object.keys(changes).filter((k) => k in PLAN_FIELDS);
      if (planned.length) {
        fail(`${p.code} is waiting for approval — its ${planned.map((k) => PLAN_FIELDS[k]).join(", ")} can't change until the project is approved or rejected`, 409);
      }
    }
    const revised = locked ? Object.keys(changes).filter((k) => k in REVISION_FIELDS) : [];
    const reason = d.reason ?? "";
    if (revised.length && reason.length < PROJECT_REASON_MIN.revision) {
      fail(`${p.code} is approved — give a reason (at least ${PROJECT_REASON_MIN.revision} characters) for changing the ${revised.map((k) => REVISION_FIELDS[k]).join(", ")}`);
    }
    await tx.project.update({ where: { id }, data });
    const newManager = managerId && managerId !== p.managerId ? managerId : null;
    if (newManager) await ensureMember(id, newManager, "Project manager", tx);
    await audit(user.email, revised.length ? "REVISE" : "UPDATE", "Project", id, tx, {
      userId: user.id,
      details: revised.length ? { changes, reason } : { changes },
    });
    return { code: p.code, name: d.name ?? p.name, newManager };
  });
  if (result.newManager && result.newManager !== user.id) {
    await notifyUsers([result.newManager], { type: "ASSIGNMENT", title: `You are the project manager of ${result.code}`, body: result.name, link: `/pm/projects/${id}` });
  }
  return ok({ id });
}

const OPEN_JOBCARD_STATUSES = ["DRAFT", "IN_PROGRESS", "ON_HOLD"] as const;
const CHANGED = "The project changed while you were working on it — refresh and try again";

const ACTION_VERB: Record<ProjectAction, string> = {
  start: "started", hold: "put on hold", resume: "resumed", complete: "completed", cancel: "cancelled", reopen: "reopened",
  submit: "submitted for approval", approve: "approved", reject: "rejected", close: "closed",
};

const actionSchema = z.object({ reason: str(500) });

const ACTION_SELECT = {
  ...PROJECT_REF, description: true, startDate: true, endDate: true, salesOrderId: true, submittedAt: true, submittedById: true,
  approvedAt: true, rejectedAt: true, startedAt: true, contractValue: true, budgetMaterial: true, budgetLabour: true,
  budgetOther: true, budgetMachine: true, budgetOverhead: true,
} as const;

async function teamOf(projectId: number, db: DbClient): Promise<number[]> {
  return (await db.projectMember.findMany({ where: { projectId }, select: { userId: true } })).map((m) => m.userId);
}

/**
 * Notify `targets` about project `projectId`. The link to the project page goes only to the users
 * whose role can open it (pm read): a team member without the module (an operator booking hours on
 * the project) gets the same notice without a link, which would only send him to the home page.
 */
async function notifyAboutProject(targets: number[], projectId: number, note: { type: string; title: string; body: string }): Promise<void> {
  if (!targets.length) return;
  const users = await prisma.user.findMany({ where: { id: { in: targets } }, select: { id: true, role: true } });
  const readers = new Set(users.filter((u) => can(u.role, "pm", "read")).map((u) => u.id));
  await notifyUsers(targets.filter((t) => readers.has(t)), { ...note, link: `/pm/projects/${projectId}` });
  await notifyUsers(targets.filter((t) => !readers.has(t)), { ...note, link: null });
}

/** Was the project put on hold while still in planning? (round-3 HOLD audit rows record where it came from) */
async function heldFromPlanning(projectId: number, db: DbClient): Promise<boolean> {
  const last = await db.auditLog.findFirst({
    where: { entity: "Project", entityId: projectId, action: "HOLD" },
    orderBy: { id: "desc" },
    select: { details: true },
  });
  const details = parseAuditDetails(last?.details);
  return Boolean(details && typeof details === "object" && (details as { from?: unknown }).from === "PLANNING");
}

/**
 * Close or cancel every open material requirement of the project (cancelRequirement: OPEN →
 * CANCELLED, PARTIALLY_ISSUED → CLOSED, reservations released, shortage indents withdrawn).
 * Work-order MRs go first: cancelling them refreshes — and may reopen — the planning MR, which a
 * later pass then closes. Returns the MR numbers.
 */
async function closeOpenRequirements(tx: Tx, projectId: number, reason: string, user: SessionUser): Promise<string[]> {
  const done: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const open = await tx.materialRequirement.findMany({
      where: { projectId, status: { in: [...OPEN_MR_STATUSES] } },
      orderBy: { id: "asc" },
      select: { id: true, number: true, source: true },
    });
    if (!open.length) break;
    open.sort((a, b) => Number(a.source === "BOM_APPROVAL") - Number(b.source === "BOM_APPROVAL") || a.id - b.id);
    for (const m of open) {
      const now = await tx.materialRequirement.findUnique({ where: { id: m.id }, select: { status: true } });
      if (!now || !(OPEN_MR_STATUSES as readonly string[]).includes(now.status)) continue;
      await cancelRequirement(tx, m.id, reason, user);
      if (!done.includes(m.number)) done.push(m.number);
    }
  }
  return done;
}

/** Release the stock held for the project itself: PROJECT reservations, plus MANUAL holds tagged with it. */
async function releaseProjectReservations(tx: Tx, projectId: number, reason: string): Promise<number> {
  const own = await releaseFor(tx, RES_REF.PROJECT, projectId, reason);
  const manual = await tx.stockReservation.updateMany({
    where: { projectId, refType: RES_REF.MANUAL, status: "ACTIVE" },
    data: { status: "RELEASED", releasedAt: new Date(), releaseReason: reason.slice(0, 500) },
  });
  return own + manual.count;
}

type OpenCard = { id: number; number: string; status: string };

/**
 * Cancel guard: refused once any operation on the project's jobcards is completed (finished work is
 * completed, not cancelled), or when an open jobcard cannot be cancelled (B6 cancelBlocker: a live
 * issue slip, a production batch, an open vendor work order). Returns the open jobcards linked by
 * projectId, which the cancel takes along.
 */
async function cancellableJobcards(p: { id: number; code: string }, tx: Tx): Promise<OpenCard[]> {
  const linked = await linkedJobcardsOf(p, tx);
  if (!linked.length) return [];
  const done = await tx.jobcardOperation.findFirst({
    where: { jobcardId: { in: linked.map((j) => j.id) }, status: "COMPLETED" },
    orderBy: [{ jobcardId: "asc" }, { sequence: "asc" }],
    select: { jobcardId: true, sequence: true, processName: true },
  });
  if (done) {
    const number = linked.find((j) => j.id === done.jobcardId)?.number ?? "a linked jobcard";
    fail(`Operation ${done.sequence} (${done.processName}) on ${number} is completed — a project with finished work can't be cancelled; complete it instead`, 409);
  }
  const open = linked.filter((j) => j.projectId === p.id && (OPEN_JOBCARD_STATUSES as readonly string[]).includes(j.status));
  for (const jc of open) {
    const blocker = await cancelBlocker(tx, jc.id);
    if (blocker) fail(`${jc.number}: ${blocker}`, 409);
  }
  return open;
}

/** The cancel cascade: the open jobcards (as B6 cancelJobcard does), the project's MRs and its own reservations. */
async function cancelProjectWork(tx: Tx, p: { id: number; code: string }, cards: OpenCard[], reason: string, user: SessionUser) {
  const now = new Date();
  const why = `Project ${p.code} cancelled: ${reason}`;
  const jobcardsCancelled: string[] = [];
  const materialRequirementsCancelled: string[] = [];
  let reservationsReleased = 0;
  for (const jc of cards) {
    const claim = await tx.jobcard.updateMany({
      where: { id: jc.id, status: jc.status as JobcardStatus },
      data: { status: "CANCELLED", cancelReason: why.slice(0, 500), cancelledAt: now },
    });
    if (claim.count !== 1) fail(`Jobcard ${jc.number} changed while the project was being cancelled — refresh and try again`, 409);
    const jcWhy = `Jobcard ${jc.number} cancelled with project ${p.code}: ${reason}`;
    const mrs = await cancelRequirementsForJobcard(tx, jc.id, jcWhy, user);
    const released = await releaseFor(tx, RES_REF.JOBCARD, jc.id, jcWhy);
    await tx.jobcardNote.create({ data: { jobcardId: jc.id, kind: "CANCEL", authorId: user.id, body: `Cancelled with project ${p.code}: ${reason}`.slice(0, 1000) } });
    await audit(user.email, "CANCEL", "Jobcard", jc.id, tx, {
      userId: user.id,
      details: { from: jc.status, to: "CANCELLED", reason, project: p.code, materialRequirementsCancelled: mrs, jobcardReservationsReleased: released },
    });
    jobcardsCancelled.push(jc.number);
    for (const m of mrs) if (!materialRequirementsCancelled.includes(m)) materialRequirementsCancelled.push(m);
    reservationsReleased += released;
  }
  for (const m of await closeOpenRequirements(tx, p.id, why, user)) if (!materialRequirementsCancelled.includes(m)) materialRequirementsCancelled.push(m);
  reservationsReleased += await releaseProjectReservations(tx, p.id, why);
  return { jobcardsCancelled, materialRequirementsCancelled, reservationsReleased };
}

/**
 * Project actions. Status actions: start (startProjectTx), hold, resume, complete (closure
 * eligibility), cancel (guarded, takes the open jobcards, MRs and reservations along), reopen
 * (Admin / Manager; never once closed). Lifecycle actions (round 3, status stays): submit, approve /
 * reject (APPROVE_PROJECT grant; the submitter can't approve unless Admin), close.
 */
export async function projectAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isProjectAction(action)) fail("Unknown project action", 404);
  const reason = parseBody(actionSchema, body).reason ?? "";
  if (isLifecycleAction(action)) return lifecycleAction(id, action, reason, user);
  const spec = PROJECT_ACTIONS[action];
  if (action === "cancel" && reason.length < PROJECT_REASON_MIN.cancel) fail("Give a reason for cancelling the project (at least 5 characters)");
  const outcome = await prisma.$transaction(async (tx) => {
    const p = await tx.project.findUnique({ where: { id }, select: ACTION_SELECT });
    if (!p) fail("Project not found", 404);
    if (spec.adminOnly) {
      if (!isPmAdmin(user)) fail("Only an Admin or Manager can reopen a completed project", 403);
    } else {
      assertManage(user, p);
    }
    if (action === "reopen" && p.closedAt) fail(`Project ${p.code} is closed`, 409);
    if (action === "start") {
      // The one PLANNING → ACTIVE transition (B7 runs it on a project jobcard's first operation).
      await startProjectTx(tx, id, user);
      // Started while still waiting for a decision (approval not required): nothing is left to approve.
      await resolveApprovalNotices(id, tx);
      return { p, to: "ACTIVE" as ProjectStatusKey, cancelledTasks: 0, extra: {} as Record<string, unknown>, members: await teamOf(id, tx) };
    }
    if (!(spec.from as string[]).includes(p.status)) {
      fail(`${p.code} is ${PROJECT_STATUS_LABEL[p.status as ProjectStatusKey].toLowerCase()} — it can't be ${ACTION_VERB[action]}`, 409);
    }
    let to: ProjectStatusKey = spec.to;
    // Under requireProjectApproval a project held while still in planning goes back to planning (it
    // starts through "start", which checks the approval), not straight to active.
    const fromPlanning = action === "resume" && (await heldFromPlanning(id, tx));
    if (fromPlanning && (await getControls(tx)).requireProjectApproval) to = "PLANNING";
    if (action === "complete") await assertClosureEligible(id, tx);
    const cards = action === "cancel" ? await cancellableJobcards(p, tx) : [];
    const now = new Date();
    const stamp = `${fmtDate(now)} by ${user.name}`;
    const data: Prisma.ProjectUpdateManyMutationInput = { status: to };
    // An active project has a start date (a project held while still in planning starts on resume).
    if (action === "resume" && to === "ACTIVE" && !p.startDate) data.startDate = dateOfIso(todayISO());
    // ... and this is when it starts (startProjectTx stamps the same on "start").
    if (fromPlanning && to === "ACTIVE" && !p.startedAt) data.startedAt = now;
    // Running now (approval not required): a submission still waiting has nothing left to decide.
    if (fromPlanning && to === "ACTIVE") await resolveApprovalNotices(id, tx);
    if (action === "complete") data.completedAt = now;
    if (action === "reopen") data.completedAt = null;
    if (action === "cancel") data.description = appendNote(p.description, `Cancelled on ${stamp}: ${reason}`);
    if (action === "hold" && reason) data.description = appendNote(p.description, `Put on hold on ${stamp}: ${reason}`);
    const claim = await tx.project.updateMany({ where: { id, status: p.status as ProjectStatusKey, closedAt: null }, data });
    if (claim.count !== 1) fail(CHANGED, 409);
    let cancelledTasks = 0;
    const extra: Record<string, unknown> = {};
    if (action === "complete") {
      await tx.projectPhase.updateMany({ where: { projectId: id, status: { not: "COMPLETED" } }, data: { status: "COMPLETED", completedAt: now } });
      const why = `Project ${p.code} completed`;
      extra.materialRequirementsClosed = await closeOpenRequirements(tx, id, why, user);
      extra.reservationsReleased = await releaseProjectReservations(tx, id, why);
    }
    if (action === "cancel") {
      cancelledTasks = (await tx.projectTask.updateMany({ where: { projectId: id, status: { in: OPEN_TASK_STATUSES } }, data: { status: "CANCELLED", completedAt: null } })).count;
      Object.assign(extra, await cancelProjectWork(tx, p, cards, reason, user));
      await resolveApprovalNotices(id, tx);
    }
    await audit(user.email, action.toUpperCase(), "Project", id, tx, {
      userId: user.id,
      details: { from: p.status, to, ...(reason ? { reason } : {}), ...(action === "cancel" ? { cancelledTasks } : {}), ...extra },
    });
    return { p, to, cancelledTasks, extra, members: await teamOf(id, tx) };
  }, { timeout: 30_000, maxWait: 10_000 });
  if (action !== "reopen") {
    const targets = [...new Set([...outcome.members, ...(outcome.p.managerId ? [outcome.p.managerId] : [])])].filter((u) => u !== user.id);
    await notifyAboutProject(targets, id, {
      type: "INFO",
      title: `Project ${outcome.p.code} ${ACTION_VERB[action]}`,
      body: reason ? `${outcome.p.name} — ${reason}` : outcome.p.name,
    });
  }
  return ok({ id, status: outcome.to, cancelledTasks: outcome.cancelledTasks, ...outcome.extra });
}

/** Budget heads frozen into Project.baselineBudget on approval. */
function baselineOf(p: { contractValue: unknown; budgetMaterial: unknown; budgetLabour: unknown; budgetOther: unknown; budgetMachine: unknown; budgetOverhead: unknown }) {
  const material = round2(Number(p.budgetMaterial));
  const labour = round2(Number(p.budgetLabour));
  const other = round2(Number(p.budgetOther));
  const machine = round2(Number(p.budgetMachine));
  const overhead = round2(Number(p.budgetOverhead));
  return { material, labour, other, machine, overhead, total: round2(material + labour + other + machine + overhead), contractValue: round2(Number(p.contractValue)) };
}

/** Once the approval is decided, the approvers' "waiting for your approval" notices are done. */
async function resolveApprovalNotices(projectId: number, db: DbClient): Promise<void> {
  await db.notification.updateMany({ where: { type: "APPROVAL", link: `/pm/projects/${projectId}`, isRead: false }, data: { isRead: true } });
}

/** submit · approve · reject · close — the status stays; the stage follows the timestamps (projectStage). */
async function lifecycleAction(id: number, action: ProjectLifecycleAction, reason: string, user: SessionUser): Promise<Response> {
  const outcome = await prisma.$transaction(async (tx) => {
    // DB-fresh right check first: deciding needs the APPROVE_PROJECT grant (Admin / Manager hold it).
    if (action === "approve" || action === "reject") await assertGrant(user, "APPROVE_PROJECT", tx);
    const p = await tx.project.findUnique({ where: { id }, select: ACTION_SELECT });
    if (!p) fail("Project not found", 404);
    if (action === "submit" || action === "close") assertManage(user, p);
    const stage = projectStage(p);
    const statusWord = PROJECT_STATUS_LABEL[p.status as ProjectStatusKey].toLowerCase();
    const now = new Date();

    if (action === "close") {
      if (p.closedAt) fail(`Project ${p.code} is already closed`, 409);
      if (p.status !== "COMPLETED") fail(`${p.code} is ${statusWord} — complete the project before closing it`, 409);
      await assertClosureEligible(id, tx);
      const claim = await tx.project.updateMany({ where: { id, status: "COMPLETED", closedAt: null }, data: { closedAt: now, closedById: user.id, closeReason: reason || null } });
      if (claim.count !== 1) fail(CHANGED, 409);
      await audit(user.email, "CLOSE", "Project", id, tx, { userId: user.id, details: { from: "Completed", to: "Closed", ...(reason ? { reason } : {}) } });
      return { p, notify: await teamOf(id, tx), type: "INFO" as const, title: `Project ${p.code} closed` };
    }

    if (p.status !== "PLANNING") {
      fail(action === "submit"
        ? `${p.code} is ${statusWord} — only a project in planning is submitted for approval`
        : `${p.code} is ${statusWord} — only a project in planning can be ${ACTION_VERB[action]}`, 409);
    }
    if (action === "submit") {
      if (stage === "PENDING_APPROVAL") fail(`${p.code} is already waiting for approval`, 409);
      if (stage === "APPROVED") fail(`${p.code} is already approved`, 409);
      if (!p.managerId) fail("Name a project manager before submitting the project for approval");
      if (!p.startDate || !p.endDate) fail("Set the planned start and end dates before submitting the project for approval");
      // The stage reads the decision made at/after the last submission: a resubmission lands
      // strictly after the previous decision, or the project would still read rejected.
      const submittedAt = new Date(Math.max(now.getTime(), (p.rejectedAt?.getTime() ?? -1) + 1, (p.approvedAt?.getTime() ?? -1) + 1));
      const claim = await tx.project.updateMany({ where: { id, status: "PLANNING", submittedAt: p.submittedAt }, data: { submittedAt, submittedById: user.id } });
      if (claim.count !== 1) fail(CHANGED, 409);
      await audit(user.email, "SUBMIT", "Project", id, tx, {
        userId: user.id,
        details: { from: PROJECT_STAGE_LABELS[stage], to: PROJECT_STAGE_LABELS.PENDING_APPROVAL },
      });
      return { p, notify: await grantHolders("APPROVE_PROJECT", tx), type: "APPROVAL" as const, title: `Project ${p.code} is waiting for your approval` };
    }

    if (stage === "APPROVED") fail(`${p.code} is already approved`, 409);
    if (stage !== "PENDING_APPROVAL") fail("Submit the project for approval first", 409);
    const pending = { id, status: "PLANNING" as const, submittedAt: p.submittedAt, approvedAt: p.approvedAt, rejectedAt: p.rejectedAt };
    const people = [p.submittedById, p.managerId].filter((u): u is number => typeof u === "number");
    // Never before the submission it decides (the stage compares the two).
    const decidedAt = new Date(Math.max(now.getTime(), p.submittedAt?.getTime() ?? 0));
    if (action === "approve") {
      if (p.submittedById === user.id && user.role !== "ADMIN") fail("You submitted this project — another approver must approve it", 403);
      // The baseline needs what submit needed: a manager and an ordered pair of planned dates.
      if (!p.managerId) fail("Name a project manager before approving the project");
      if (!p.startDate || !p.endDate) fail("Set the planned start and end dates before approving the project");
      if (p.endDate.getTime() < p.startDate.getTime()) fail("The end date can't be before the start date");
      const baseline = baselineOf(p);
      const claim = await tx.project.updateMany({
        where: pending,
        data: {
          approvedAt: decidedAt, approvedById: user.id,
          baselineLockedAt: decidedAt, baselineStartDate: p.startDate, baselineEndDate: p.endDate, baselineBudget: JSON.stringify(baseline),
        },
      });
      if (claim.count !== 1) fail(CHANGED, 409);
      await resolveApprovalNotices(id, tx);
      await audit(user.email, "APPROVE", "Project", id, tx, {
        userId: user.id,
        details: { from: "Pending approval", to: "Approved", baseline: { startDate: isoOf(p.startDate), endDate: isoOf(p.endDate), ...baseline } },
      });
      return { p, notify: people, type: "INFO" as const, title: `Project ${p.code} approved` };
    }
    if (reason.length < PROJECT_REASON_MIN.reject) fail(`Give a reason for rejecting the project (at least ${PROJECT_REASON_MIN.reject} characters)`);
    const claim = await tx.project.updateMany({ where: pending, data: { rejectedAt: decidedAt, rejectReason: reason } });
    if (claim.count !== 1) fail(CHANGED, 409);
    await resolveApprovalNotices(id, tx);
    await audit(user.email, "REJECT", "Project", id, tx, { userId: user.id, details: { from: "Pending approval", to: "Rejected", reason } });
    return { p, notify: people, type: "INFO" as const, title: `Project ${p.code} rejected` };
  }, { timeout: 30_000, maxWait: 10_000 });
  const targets = [...new Set(outcome.notify)].filter((u) => u !== user.id);
  await notifyAboutProject(targets, id, {
    type: outcome.type,
    title: outcome.title,
    body: reason ? `${outcome.p.name} — ${reason}` : outcome.p.name,
  });
  const after = await prisma.project.findUnique({ where: { id }, select: { status: true, submittedAt: true, approvedAt: true, rejectedAt: true, closedAt: true } });
  return ok({ id, status: after?.status ?? outcome.p.status, stage: after ? projectStage(after) : null });
}

/* ───────── round 3: from a sales order, closure checklist, linked documents ───────── */

const fromSalesOrderSchema = z.object({
  name: str(160), managerId: ref, location: str(160), startDate: day, endDate: day, priority: z.enum(PRIORITIES).optional(),
  contractValue: money, budgetMaterial: money, budgetLabour: money, budgetOther: money, budgetMachine: money, budgetOverhead: money,
  description: str(4000),
});

/**
 * POST /pm-projects/from-sales-order/:soId — a project prefilled from a confirmed, processing or
 * dispatched order, created through createProject: the order's customer, contract value = its
 * subtotal, planned end = its promised delivery date (start today, or the delivery date once that
 * has passed). The body may override the name, manager, dates, budgets and description.
 */
export async function projectFromSalesOrder(soId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(fromSalesOrderSchema, body);
  const so = await prisma.salesOrder.findUnique({
    where: { id: soId },
    select: { id: true, number: true, status: true, partyId: true, deliveryDate: true, party: { select: { name: true } } },
  });
  if (!so) fail("Sales order not found", 404);
  if (!(PROJECT_SO_STATUSES as readonly string[]).includes(so.status)) fail(soStatusError(so));
  const existing = await projectForSalesOrder(so.id);
  if (existing) fail(`Sales order ${so.number} already has project ${existing.code} — one sales order carries one project`, 409);
  const today = todayISO();
  const delivery = so.deliveryDate ? todayISO(so.deliveryDate) : null;
  const endDate = d.endDate !== undefined ? d.endDate : delivery;
  const startDate = d.startDate !== undefined ? d.startDate : endDate && endDate < today ? endDate : today;
  return createProject({
    name: d.name || `${so.number} — ${so.party.name}`,
    partyId: so.partyId,
    salesOrderId: so.id,
    managerId: d.managerId,
    location: d.location,
    startDate,
    endDate,
    priority: d.priority,
    contractValue: d.contractValue,
    budgetMaterial: d.budgetMaterial,
    budgetLabour: d.budgetLabour,
    budgetOther: d.budgetOther,
    budgetMachine: d.budgetMachine,
    budgetOverhead: d.budgetOverhead,
    description: d.description,
  }, user);
}

/** GET /pm-projects/:id/closure — the closure checklist (what complete / close would refuse). */
export async function projectClosure(id: number, db: DbClient = prisma): Promise<ClosureEligibility> {
  return closureEligibility(id, db);
}

/** GET /pm-projects/:id/documents — documents linked to the project that the viewer's role can read. */
export async function projectDocuments(id: number, user: SessionUser, db: DbClient = prisma): Promise<LinkedDocSection[]> {
  return projectLinkedDocuments(id, user.role, db);
}

/* ───────── phases ───────── */

const phaseSchema = z.object({
  projectId: ref, name: str(120), description: str(2000), sequence: numberish, startDate: day, endDate: day, progressPct: numberish,
});

function progressValue(v: number | null | undefined): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (v < 0 || v > 100) fail("Progress must be between 0 and 100 %");
  return Math.round(v);
}

async function phaseWithProject(id: number, db: DbClient) {
  const phase = await db.projectPhase.findUnique({ where: { id }, include: { project: { select: PROJECT_REF } } });
  if (!phase) fail("Phase not found", 404);
  return phase;
}

export async function createPhase(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(phaseSchema, body);
  if (!d.projectId) fail("Select the project");
  if (!d.name || d.name.length < 2) fail("Give the phase a name");
  if (d.startDate && d.endDate && d.endDate < d.startDate) fail("The phase can't end before it starts");
  const progressPct = progressValue(d.progressPct);
  const row = await prisma.$transaction(async (tx) => {
    const p = await projectRef(d.projectId!, tx);
    assertManage(user, p);
    assertOpen(p);
    const last = await tx.projectPhase.aggregate({ where: { projectId: p.id }, _max: { sequence: true } });
    const sequence = d.sequence !== undefined && d.sequence !== null ? Math.round(d.sequence) : (last._max.sequence ?? 0) + 10;
    const created = await tx.projectPhase.create({
      data: {
        projectId: p.id, name: d.name!, description: d.description || null, sequence,
        startDate: d.startDate ? dateOfIso(d.startDate) : null, endDate: d.endDate ? dateOfIso(d.endDate) : null,
        progressPct: progressPct ?? null,
      },
    });
    await audit(user.email, "CREATE", "ProjectPhase", created.id, tx);
    return created;
  });
  return ok({ id: row.id }, 201);
}

export async function updatePhase(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(phaseSchema, body);
  if (d.name !== undefined && d.name.length < 2) fail("Give the phase a name");
  const progressPct = progressValue(d.progressPct);
  await prisma.$transaction(async (tx) => {
    const phase = await phaseWithProject(id, tx);
    assertManage(user, phase.project);
    assertOpen(phase.project);
    if (d.projectId && d.projectId !== phase.projectId) fail("A phase can't move to another project", 400);
    const start = d.startDate === undefined ? isoOf(phase.startDate) || null : d.startDate;
    const end = d.endDate === undefined ? isoOf(phase.endDate) || null : d.endDate;
    if (start && end && end < start) fail("The phase can't end before it starts");
    await tx.projectPhase.update({
      where: { id },
      data: {
        name: d.name, description: nullIfEmpty(d.description),
        sequence: d.sequence === undefined || d.sequence === null ? undefined : Math.round(d.sequence),
        startDate: dateOrNull(d.startDate), endDate: dateOrNull(d.endDate), progressPct,
      },
    });
    await audit(user.email, "UPDATE", "ProjectPhase", id, tx);
  });
  return ok({ id });
}

export async function deletePhase(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const phase = await phaseWithProject(id, tx);
    assertManage(user, phase.project);
    assertOpen(phase.project);
    const [tasks, entries] = await Promise.all([
      tx.projectTask.count({ where: { phaseId: id } }),
      tx.timesheet.count({ where: { phaseId: id } }),
    ]);
    if (tasks) fail(`Phase "${phase.name}" still has ${plural(tasks, "task")} — move or delete them first`, 409);
    if (entries) fail(`Hours are booked on phase "${phase.name}" (${plural(entries, "timesheet entry", "timesheet entries")}) — it can't be deleted`, 409);
    await tx.projectPhase.delete({ where: { id } });
    await audit(user.email, "DELETE", "ProjectPhase", id, tx);
  });
  return ok({ id, deleted: true });
}

export async function phaseAction(id: number, action: string, user: SessionUser): Promise<Response> {
  if (!isPhaseAction(action)) fail("Unknown phase action", 404);
  const spec = PHASE_ACTIONS[action];
  await prisma.$transaction(async (tx) => {
    const phase = await phaseWithProject(id, tx);
    assertManage(user, phase.project);
    assertOpen(phase.project);
    if (!(spec.from as string[]).includes(phase.status)) {
      fail(`Phase "${phase.name}" is ${phase.status.replace(/_/g, " ").toLowerCase()} — it can't be ${action === "start" ? "started" : action === "complete" ? "completed" : "reopened"}`, 409);
    }
    if (action === "complete") {
      const open = await tx.projectTask.count({ where: { phaseId: id, status: { in: OPEN_TASK_STATUSES } } });
      if (open) fail(`${plural(open, "task is", "tasks are")} still open in "${phase.name}" — finish or cancel them first`, 409);
    }
    const claim = await tx.projectPhase.updateMany({
      where: { id, status: phase.status },
      data: { status: spec.to, completedAt: spec.to === "COMPLETED" ? new Date() : null },
    });
    if (claim.count !== 1) fail("The phase changed while you were working on it — refresh and try again", 409);
    await audit(user.email, action.toUpperCase(), "ProjectPhase", id, tx);
  });
  return ok({ id, status: spec.to });
}

/* ───────── tasks ───────── */

const taskSchema = z.object({
  projectId: ref, phaseId: ref, title: str(200), description: str(4000), assigneeId: ref,
  startDate: day, dueDate: day, plannedHours: numberish, priority: z.enum(PRIORITIES).optional(),
  status: z.enum(TASK_STATUSES).optional(), dependsOnId: ref, sequence: numberish,
});

function plannedHoursValue(v: number | null | undefined): number | null | undefined {
  if (v === undefined || v === null) return v;
  if (v < 0 || v > 10000) fail("Planned hours must be between 0 and 10,000");
  return v === 0 ? null : round2(v);
}

/** Assignees are team members (or the manager) who can open project tasks. */
async function assertAssignee(p: ProjectRef, userId: number, db: DbClient) {
  const u = await activeInternalUser(userId, db);
  if (!u) fail("The assignee must be an active internal user");
  if (!(TASK_ASSIGNEE_ROLES as readonly string[]).includes(u.role)) {
    fail(`${u.name} can't see project tasks (role ${u.role.replace(/_/g, " ").toLowerCase()}) — assign the task to an engineer, supervisor or staff member`);
  }
  if (p.managerId !== userId && !(await isMember(p.id, userId, db))) {
    fail(`${u.name} isn't on the project team — add them as a member first`);
  }
  return u;
}

async function assertPhaseFor(p: ProjectRef, phaseId: number, db: DbClient, forOpenWork: boolean) {
  const phase = await db.projectPhase.findUnique({ where: { id: phaseId }, select: { id: true, projectId: true, name: true, status: true } });
  if (!phase || phase.projectId !== p.id) fail("The phase doesn't belong to this project");
  if (forOpenWork && phase.status === "COMPLETED") fail(`Phase "${phase.name}" is completed — reopen the phase first`, 409);
  return phase;
}

async function assertDependency(p: ProjectRef, taskId: number | null, dependsOnId: number, db: DbClient) {
  if (taskId && dependsOnId === taskId) fail("A task can't depend on itself");
  const pre = await db.projectTask.findUnique({ where: { id: dependsOnId }, select: { projectId: true } });
  if (!pre || pre.projectId !== p.id) fail("The predecessor task must belong to the same project");
  if (!taskId) return;
  // Walk the predecessor chain in memory (one query for the project's tasks, not one per hop).
  const links = new Map((await db.projectTask.findMany({ where: { projectId: p.id }, select: { id: true, dependsOnId: true } })).map((t) => [t.id, t.dependsOnId]));
  let cur: number | null = dependsOnId;
  const seen = new Set<number>();
  while (cur) {
    if (cur === taskId) fail("That dependency would create a loop (the tasks would wait for each other)");
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = links.get(cur) ?? null;
  }
}

async function assertPredecessorDone(dependsOnId: number | null, to: string, db: DbClient) {
  if (!dependsOnId || !needsPredecessorDone(to)) return;
  const pre = await db.projectTask.findUnique({ where: { id: dependsOnId }, select: { title: true, status: true } });
  if (pre && pre.status !== "DONE" && pre.status !== "CANCELLED") {
    fail(`This task waits for "${pre.title}" (${TASK_STATUS_LABEL[pre.status as TaskStatusKey].toLowerCase()}) to finish first`, 409);
  }
}

/** A task that starts or finishes inside a phase that has not started yet starts the phase. */
async function startPhaseIfIdle(phaseId: number | null, to: string, db: DbClient) {
  if (!phaseId || (to !== "IN_PROGRESS" && to !== "DONE")) return;
  await db.projectPhase.updateMany({ where: { id: phaseId, status: "NOT_STARTED" }, data: { status: "IN_PROGRESS" } });
}

export async function createTask(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(taskSchema, body);
  if (!d.projectId) fail("Select the project");
  if (!d.title || d.title.length < 2) fail("Give the task a title");
  if (d.startDate && d.dueDate && d.dueDate < d.startDate) fail("The due date can't be before the start date");
  const plannedHours = plannedHoursValue(d.plannedHours);
  const status = d.status ?? "TODO";
  if (status === "CANCELLED") fail("A new task can't start as cancelled");
  const row = await prisma.$transaction(async (tx) => {
    const p = await projectRef(d.projectId!, tx);
    await assertTaskEditor(user, p, tx);
    assertOpen(p);
    if (d.phaseId) await assertPhaseFor(p, d.phaseId, tx, true);
    if (d.assigneeId) await assertAssignee(p, d.assigneeId, tx);
    if (d.dependsOnId) {
      await assertDependency(p, null, d.dependsOnId, tx);
      await assertPredecessorDone(d.dependsOnId, status, tx);
    }
    const last = await tx.projectTask.aggregate({ where: { projectId: p.id }, _max: { sequence: true } });
    const created = await tx.projectTask.create({
      data: {
        projectId: p.id, phaseId: d.phaseId ?? null, title: d.title!, description: d.description || null,
        assigneeId: d.assigneeId ?? null, startDate: d.startDate ? dateOfIso(d.startDate) : null,
        dueDate: d.dueDate ? dateOfIso(d.dueDate) : null, plannedHours: plannedHours ?? null,
        priority: d.priority ?? "MEDIUM", status, dependsOnId: d.dependsOnId ?? null,
        sequence: d.sequence !== undefined && d.sequence !== null ? Math.round(d.sequence) : (last._max.sequence ?? 0) + 10,
        completedAt: status === "DONE" ? new Date() : null, createdById: user.id,
      },
    });
    await startPhaseIfIdle(created.phaseId, status, tx);
    await audit(user.email, "CREATE", "ProjectTask", created.id, tx);
    return { created, code: p.code };
  });
  const t = row.created;
  if (t.assigneeId && t.assigneeId !== user.id) {
    await notifyUsers([t.assigneeId], {
      type: "ASSIGNMENT", title: `Project task: ${t.title}`,
      body: [row.code, t.dueDate ? `due ${fmtDate(t.dueDate)}` : null].filter(Boolean).join(" · "),
      link: `/pm/projects/${t.projectId}?tab=tasks`,
    });
  }
  return ok({ id: t.id }, 201);
}

async function taskWithProject(id: number, db: DbClient) {
  const task = await db.projectTask.findUnique({ where: { id }, include: { project: { select: PROJECT_REF } } });
  if (!task) fail("Task not found", 404);
  return task;
}

async function applyStatusRules(
  task: { id: number; status: string; phaseId: number | null; dependsOnId: number | null },
  to: string,
  db: DbClient,
) {
  const err = taskMoveError(task.status, to);
  if (err) fail(err, 409);
  if (to === task.status) return;
  await assertPredecessorDone(task.dependsOnId, to, db);
  if (task.phaseId && isTaskOpen(to)) {
    const phase = await db.projectPhase.findUnique({ where: { id: task.phaseId }, select: { name: true, status: true } });
    if (phase?.status === "COMPLETED") fail(`Phase "${phase.name}" is completed — reopen the phase before reopening its tasks`, 409);
  }
}

export async function updateTask(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(taskSchema, body);
  if (d.title !== undefined && d.title.length < 2) fail("Give the task a title");
  const plannedHours = plannedHoursValue(d.plannedHours);
  const outcome = await prisma.$transaction(async (tx) => {
    const task = await taskWithProject(id, tx);
    const p = task.project;
    await assertTaskEditor(user, p, tx);
    assertOpen(p);
    if (d.projectId && d.projectId !== task.projectId) fail("A task can't move to another project", 400);
    const start = d.startDate === undefined ? isoOf(task.startDate) || null : d.startDate;
    const due = d.dueDate === undefined ? isoOf(task.dueDate) || null : d.dueDate;
    if (start && due && due < start) fail("The due date can't be before the start date");
    const phaseId = d.phaseId === undefined ? task.phaseId : d.phaseId;
    const status = d.status ?? task.status;
    if (phaseId && phaseId !== task.phaseId) await assertPhaseFor(p, phaseId, tx, isTaskOpen(status));
    const assigneeId = d.assigneeId === undefined ? task.assigneeId : d.assigneeId;
    if (assigneeId && assigneeId !== task.assigneeId) await assertAssignee(p, assigneeId, tx);
    const dependsOnId = d.dependsOnId === undefined ? task.dependsOnId : d.dependsOnId;
    if (dependsOnId && dependsOnId !== task.dependsOnId) await assertDependency(p, id, dependsOnId, tx);
    if (status !== task.status) await applyStatusRules({ ...task, phaseId, dependsOnId }, status, tx);
    await tx.projectTask.update({
      where: { id },
      data: {
        title: d.title, description: nullIfEmpty(d.description), phaseId, assigneeId, dependsOnId,
        startDate: dateOrNull(d.startDate), dueDate: dateOrNull(d.dueDate), plannedHours, priority: d.priority,
        sequence: d.sequence === undefined || d.sequence === null ? undefined : Math.round(d.sequence),
        status: status as TaskStatusKey,
        completedAt: status === task.status ? undefined : status === "DONE" ? new Date() : null,
      },
    });
    // Booked hours follow the task when it moves to another phase (phase reports stay right).
    if (phaseId !== task.phaseId) await tx.timesheet.updateMany({ where: { taskId: id }, data: { phaseId } });
    await startPhaseIfIdle(phaseId, status === task.status ? "" : status, tx);
    await audit(user.email, "UPDATE", "ProjectTask", id, tx);
    return { newAssignee: assigneeId && assigneeId !== task.assigneeId ? assigneeId : null, title: d.title ?? task.title, code: p.code, projectId: p.id };
  });
  if (outcome.newAssignee && outcome.newAssignee !== user.id) {
    await notifyUsers([outcome.newAssignee], {
      type: "ASSIGNMENT", title: `Project task: ${outcome.title}`, body: outcome.code, link: `/pm/projects/${outcome.projectId}?tab=tasks`,
    });
  }
  return ok({ id });
}

const taskStatusSchema = z.object({ status: z.enum(TASK_STATUSES, { message: "Choose a valid task status" }) });

/**
 * Status only: task editors, or the task's own assignee (pm read is enough for that). Cancelling and
 * restoring change the project's scope, so they stay with the task editors.
 */
export async function setTaskStatus(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const to = parseBody(taskStatusSchema, body).status;
  const result = await prisma.$transaction(async (tx) => {
    const task = await taskWithProject(id, tx);
    const editor = await canEditTasks(user, task.project, tx);
    if (!editor && task.assigneeId !== user.id) fail("Only the task's assignee or the project team can change its status", 403);
    if (!editor && isScopeMove(task.status, to)) {
      fail(to === "CANCELLED"
        ? "Only the project manager or a team member with project edit rights can cancel a task"
        : "Only the project manager or a team member with project edit rights can restore a cancelled task", 403);
    }
    assertOpen(task.project);
    if (to === task.status) return { status: to, changed: false };
    await applyStatusRules(task, to, tx);
    const claim = await tx.projectTask.updateMany({
      where: { id, status: task.status },
      data: { status: to as TaskStatusKey, completedAt: to === "DONE" ? new Date() : null },
    });
    if (claim.count !== 1) fail("The task changed while you were working on it — refresh and try again", 409);
    await startPhaseIfIdle(task.phaseId, to, tx);
    await audit(user.email, `STATUS_${to}`, "ProjectTask", id, tx);
    return { status: to, changed: true };
  });
  return ok({ id, ...result });
}

export async function deleteTask(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const task = await taskWithProject(id, tx);
    await assertTaskEditor(user, task.project, tx);
    assertOpen(task.project);
    const booked = await tx.timesheet.aggregate({ where: { taskId: id }, _sum: { hours: true }, _count: true });
    if (booked._count) fail(`${fmtHours(Number(booked._sum.hours ?? 0))} are booked on this task — cancel it instead of deleting it`, 409);
    await tx.projectTask.delete({ where: { id } });
    await audit(user.email, "DELETE", "ProjectTask", id, tx);
  });
  return ok({ id, deleted: true });
}

/* ───────── members ───────── */

const memberSchema = z.object({ projectId: ref, userId: ref, role: str(80), costRatePerHour: money, billRatePerHour: money });

function rateValue(v: number | null | undefined, label: string): number | null | undefined {
  if (v === undefined || v === null) return v;
  if (v > 100000) fail(`${label} looks too high — enter the rate per hour`);
  return round2(v);
}

export async function addMember(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(memberSchema, body);
  if (!d.projectId) fail("Select the project");
  if (!d.userId) fail("Select the person to add");
  const cost = rateValue(d.costRatePerHour, "Cost rate");
  const bill = rateValue(d.billRatePerHour, "Bill rate");
  const row = await prisma.$transaction(async (tx) => {
    const p = await projectRef(d.projectId!, tx);
    assertManage(user, p);
    assertOpen(p);
    const u = await activeInternalUser(d.userId!, tx);
    if (!u) fail("Select an active internal user");
    if (await isMember(p.id, u.id, tx)) fail(`${u.name} is already on the team`, 409);
    const created = await tx.projectMember.create({
      data: { projectId: p.id, userId: u.id, role: d.role || null, costRatePerHour: cost ?? 0, billRatePerHour: bill ?? null },
    });
    await audit(user.email, "CREATE", "ProjectMember", created.id, tx);
    return { created, p, u };
  });
  if (row.u.id !== user.id) {
    await notifyUsers([row.u.id], { type: "INFO", title: `Added to project ${row.p.code}`, body: `${row.p.name} — you can now book hours on it`, link: "/pm/timesheets" });
  }
  return ok({ id: row.created.id }, 201);
}

async function memberWithProject(id: number, db: DbClient) {
  const m = await db.projectMember.findUnique({ where: { id }, include: { project: { select: PROJECT_REF }, user: { select: { name: true } } } });
  if (!m) fail("Team member not found", 404);
  return m;
}

export async function updateMember(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(memberSchema, body);
  const cost = rateValue(d.costRatePerHour, "Cost rate");
  const bill = rateValue(d.billRatePerHour, "Bill rate");
  const repriced = await prisma.$transaction(async (tx) => {
    const m = await memberWithProject(id, tx);
    assertManage(user, m.project);
    assertOpen(m.project);
    if ((d.userId && d.userId !== m.userId) || (d.projectId && d.projectId !== m.projectId)) {
      fail("Remove the member and add the other person instead", 400);
    }
    // Rates apply to hours booked from now on; entries already made keep the rate they were costed at.
    await tx.projectMember.update({
      where: { id },
      data: { role: nullIfEmpty(d.role), costRatePerHour: cost === undefined ? undefined : cost ?? 0, billRatePerHour: bill },
    });
    // Hours booked while no rate was set (e.g. a manager who joined the team with the project) and not
    // approved yet take the first real rate; otherwise they would stay costed at ₹0 for good.
    let count = 0;
    if (isRateSet(cost)) {
      const unpriced = await tx.timesheet.findMany({
        where: { projectId: m.projectId, userId: m.userId, status: { not: "APPROVED" }, OR: [{ costRate: null }, { costRate: { lte: 0 } }] },
        select: { id: true },
      });
      if (unpriced.length) {
        count = (await tx.timesheet.updateMany({ where: { id: { in: unpriced.map((e) => e.id) } }, data: { costRate: cost } })).count;
        for (const e of unpriced) await audit(user.email, "REPRICE", "Timesheet", e.id, tx);
      }
    }
    await audit(user.email, "UPDATE", "ProjectMember", id, tx);
    return count;
  });
  return ok({ id, repricedEntries: repriced });
}

export async function removeMember(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const m = await memberWithProject(id, tx);
    assertManage(user, m.project);
    assertOpen(m.project);
    if (m.project.managerId === m.userId) fail(`${m.user.name} is the project manager — choose another manager first`, 409);
    const open = await tx.projectTask.count({ where: { projectId: m.projectId, assigneeId: m.userId, status: { in: OPEN_TASK_STATUSES } } });
    if (open) fail(`Reassign ${m.user.name}'s ${plural(open, "open task")} before removing them from the team`, 409);
    await tx.projectMember.delete({ where: { id } });
    await audit(user.email, "DELETE", "ProjectMember", id, tx);
  });
  return ok({ id, deleted: true });
}

/* ───────── timesheets ───────── */

const entrySchema = z.object({
  userId: ref, projectId: ref, phaseId: ref, taskId: ref, date: day, hours: numberish, billable: flag, notes: str(500),
});

/** Admin / Manager may keep someone else's timesheet (e.g. shop-floor staff without a login session). */
async function targetUserFor(user: SessionUser, requested: number | null | undefined, db: DbClient): Promise<{ id: number; name: string }> {
  if (!requested || requested === user.id) return { id: user.id, name: user.name };
  if (!isPmAdmin(user)) fail("You can only book your own hours", 403);
  const u = await activeInternalUser(requested, db);
  if (!u) fail("Select an active internal user");
  return { id: u.id, name: u.name };
}

type ResolvedTarget = { project: ProjectRef; phaseId: number | null; taskId: number | null; costRate: number };

/** The project must be open and the person on its team; phase / task must belong to the project. */
async function resolveTarget(
  db: DbClient,
  who: { id: number; name: string },
  projectId: number,
  phaseId: number | null,
  taskId: number | null,
): Promise<ResolvedTarget> {
  const project = await db.project.findUnique({ where: { id: projectId }, select: PROJECT_REF });
  if (!project) fail("Project not found", 404);
  if (!isProjectOpen(project.status)) {
    fail(`${project.code} is ${PROJECT_STATUS_LABEL[project.status as ProjectStatusKey].toLowerCase()} — hours can't be booked on it`, 409);
  }
  const member = await db.projectMember.findUnique({ where: { projectId_userId: { projectId, userId: who.id } }, select: { costRatePerHour: true } });
  if (!member) fail(`${who.name} isn't on the team of ${project.code} — the project manager must add them as a member first`);
  let phase = phaseId;
  if (taskId) {
    const t = await db.projectTask.findUnique({ where: { id: taskId }, select: { projectId: true, phaseId: true, status: true, title: true } });
    if (!t || t.projectId !== projectId) fail("The task doesn't belong to this project");
    if (t.status === "CANCELLED") fail(`Task "${t.title}" is cancelled — hours can't be booked on it`, 409);
    if (phaseId && t.phaseId && t.phaseId !== phaseId) fail(`Task "${t.title}" belongs to another phase`);
    phase = t.phaseId ?? phaseId;
  }
  if (phase) {
    const ph = await db.projectPhase.findUnique({ where: { id: phase }, select: { projectId: true } });
    if (!ph || ph.projectId !== projectId) fail("The phase doesn't belong to this project");
  }
  return { project, phaseId: phase ?? null, taskId: taskId ?? null, costRate: round2(Number(member.costRatePerHour)) };
}

function weekdayOf(iso: string): string {
  return WEEKDAY_LABELS[(dateOfIso(iso).getUTCDay() + 6) % 7];
}

/** At most 24 hours per person per day across every project. */
async function assertDayCap(db: DbClient, userId: number, additions: Map<string, number>, excludeIds: number[]) {
  const dates = [...additions.keys()];
  if (!dates.length) return;
  const existing = await db.timesheet.findMany({
    where: { userId, date: { in: dates.map(dateOfIso) }, ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}) },
    select: { date: true, hours: true },
  });
  const booked = new Map<string, number>();
  for (const e of existing) booked.set(isoOf(e.date), round2((booked.get(isoOf(e.date)) ?? 0) + Number(e.hours)));
  for (const [iso, hours] of additions) {
    const total = round2((booked.get(iso) ?? 0) + hours);
    if (total > DAY_HOURS_MAX + 0.001) {
      fail(`${weekdayOf(iso)} ${fmtDate(dateOfIso(iso))}: ${fmtHours(total)} booked in total — at most ${DAY_HOURS_MAX} hours per person per day`);
    }
  }
}

function validHours(raw: number | null | undefined, label = "Hours"): number {
  if (raw === undefined || raw === null) fail(`${label}: enter the hours`);
  const h = round2(raw);
  const err = hoursError(h);
  if (err) fail(`${label}: ${err}`);
  return h;
}

function assertNotFuture(iso: string) {
  if (iso > todayISO()) fail(`${weekdayOf(iso)} ${fmtDate(dateOfIso(iso))} is in the future — hours can only be booked for today or earlier`);
}

export async function createTimesheet(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(entrySchema, body);
  if (!d.projectId) fail("Select the project");
  if (!d.date) fail("Enter the date");
  assertNotFuture(d.date);
  const hours = validHours(d.hours);
  const row = await prisma.$transaction(async (tx) => {
    const who = await targetUserFor(user, d.userId, tx);
    const t = await resolveTarget(tx, who, d.projectId!, d.phaseId ?? null, d.taskId ?? null);
    await assertDayCap(tx, who.id, new Map([[d.date!, hours]]), []);
    const created = await tx.timesheet.create({
      data: {
        userId: who.id, projectId: t.project.id, phaseId: t.phaseId, taskId: t.taskId, date: dateOfIso(d.date!), hours,
        billable: d.billable ?? false, notes: d.notes || null, status: "DRAFT", costRate: t.costRate,
      },
    });
    await audit(user.email, "CREATE", "Timesheet", created.id, tx);
    return created;
  });
  return ok({ id: row.id }, 201);
}

async function entryForChange(id: number, user: SessionUser, db: DbClient) {
  const e = await db.timesheet.findUnique({ where: { id }, include: { user: { select: { id: true, name: true } } } });
  if (!e) fail("Timesheet entry not found", 404);
  if (e.userId !== user.id && !isPmAdmin(user)) fail("You can only change your own hours", 403);
  if (!(EDITABLE_TIMESHEET_STATUSES as string[]).includes(e.status)) {
    fail(e.status === "APPROVED"
      ? "Approved hours are locked"
      : "Submitted hours are locked — recall the week to change them", 409);
  }
  return e;
}

export async function updateTimesheet(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(entrySchema, body);
  await prisma.$transaction(async (tx) => {
    const e = await entryForChange(id, user, tx);
    if (d.userId && d.userId !== e.userId) fail("An entry can't move to another person", 400);
    const date = d.date === undefined ? isoOf(e.date) : d.date;
    if (!date) fail("Enter the date");
    if (d.date !== undefined) assertNotFuture(date);
    const hours = d.hours === undefined ? round2(Number(e.hours)) : validHours(d.hours);
    const projectId = d.projectId ?? e.projectId;
    const taskId = d.taskId === undefined ? e.taskId : d.taskId;
    // A new task brings its own phase (the old phase would clash with it); otherwise keep the entry's phase.
    const phaseId = d.phaseId !== undefined ? d.phaseId : d.taskId && d.taskId !== e.taskId ? null : e.phaseId;
    const t = await resolveTarget(tx, e.user, projectId, phaseId, taskId);
    await assertDayCap(tx, e.userId, new Map([[date, hours]]), [id]);
    await tx.timesheet.update({
      where: { id },
      data: {
        projectId: t.project.id, phaseId: t.phaseId, taskId: t.taskId, date: dateOfIso(date), hours,
        billable: d.billable, notes: nullIfEmpty(d.notes), status: "DRAFT",
        // A booked entry keeps its cost rate; moving it to another project costs it at that team's rate.
        ...(t.project.id !== e.projectId ? { costRate: t.costRate } : {}),
      },
    });
    await audit(user.email, "UPDATE", "Timesheet", id, tx);
  });
  return ok({ id });
}

export async function deleteTimesheet(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    await entryForChange(id, user, tx);
    await tx.timesheet.delete({ where: { id } });
    await audit(user.email, "DELETE", "Timesheet", id, tx);
  });
  return ok({ id, deleted: true });
}

const weekRowSchema = z.object({
  projectId: ref, phaseId: ref, taskId: ref, billable: flag, notes: str(500),
  hours: z.array(z.union([z.number(), z.string(), z.null()])).max(7),
});
const weekSchema = z.object({ weekStart: day, userId: ref, rows: z.array(weekRowSchema).max(80) });

function rowKey(projectId: number, phaseId: number | null, taskId: number | null, billable: boolean): string {
  return `${projectId}|${taskId ? `t${taskId}` : `p${phaseId ?? 0}`}|${billable ? 1 : 0}`;
}

function weekStartOf(raw: string | null | undefined): string {
  if (!raw) fail("Choose the week");
  const monday = weekStartIso(raw);
  if (monday !== raw) fail("The week must start on a Monday", 400);
  return monday;
}

/**
 * Save the person's draft hours for one week (the Mon–Sun grid): each row is project / phase / task /
 * billable with seven day cells. Draft and rejected entries are reconciled in place (so booked entries
 * keep their cost rate); submitted and approved entries are locked and left alone.
 */
export async function saveWeek(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(weekSchema, body);
  const weekStart = weekStartOf(d.weekStart);
  const days = weekDaysIso(weekStart);
  const today = todayISO();
  type Cell = { key: string; projectId: number; phaseId: number | null; taskId: number | null; billable: boolean; notes: string | null; date: string; hours: number; rowNo: number };
  const wanted = new Map<string, Cell>(); // key|date → cell
  d.rows.forEach((r, idx) => {
    const rowNo = idx + 1;
    const cells = r.hours.map((v) => (v === null || String(v).trim() === "" ? 0 : Number(String(v).replace(/,/g, ""))));
    // Check every cell first: a row of unreadable cells must not count as "empty" (which would delete
    // its saved drafts), and a negative cell must not net off against another row of the same work.
    cells.forEach((raw, i) => {
      if (!Number.isFinite(raw)) fail(`Row ${rowNo}, ${WEEKDAY_LABELS[i]}: enter the hours as a number`);
      if (raw < 0) fail(`Row ${rowNo}, ${WEEKDAY_LABELS[i]}: hours can't be negative`);
    });
    if (!cells.some((h) => h !== 0)) return;
    if (!r.projectId) fail(`Row ${rowNo}: select the project`);
    cells.forEach((raw, i) => {
      if (raw === 0) return;
      const date = days[i];
      if (date > today) fail(`Row ${rowNo}: ${WEEKDAY_LABELS[i]} ${fmtDate(dateOfIso(date))} is in the future — hours can only be booked for today or earlier`);
      const key = rowKey(r.projectId!, r.phaseId ?? null, r.taskId ?? null, r.billable ?? false);
      const prev = wanted.get(`${key}|${date}`);
      const hours = round2((prev?.hours ?? 0) + raw);
      const err = hoursError(hours);
      if (err) fail(`Row ${rowNo}, ${WEEKDAY_LABELS[i]}: ${err}`);
      wanted.set(`${key}|${date}`, {
        key, projectId: r.projectId!, phaseId: r.phaseId ?? null, taskId: r.taskId ?? null, billable: r.billable ?? false,
        notes: prev?.notes ?? (r.notes || null), date, hours, rowNo,
      });
    });
  });

  const result = await prisma.$transaction(async (tx) => {
    const who = await targetUserFor(user, d.userId, tx);
    const existing = await tx.timesheet.findMany({
      where: { userId: who.id, date: { gte: dateOfIso(weekStart), lte: dateOfIso(days[6]) } },
      orderBy: { id: "asc" },
    });
    const locked = existing.filter((e) => !(EDITABLE_TIMESHEET_STATUSES as string[]).includes(e.status));
    const editable = existing.filter((e) => (EDITABLE_TIMESHEET_STATUSES as string[]).includes(e.status));
    const pool = new Map<string, typeof editable>();
    for (const e of editable) {
      const k = `${rowKey(e.projectId, e.phaseId, e.taskId, e.billable)}|${isoOf(e.date)}`;
      pool.set(k, [...(pool.get(k) ?? []), e]);
    }

    // Day totals: locked hours + the whole new grid, at most 24 h per day.
    const perDay = new Map<string, number>();
    for (const e of locked) perDay.set(isoOf(e.date), round2((perDay.get(isoOf(e.date)) ?? 0) + Number(e.hours)));
    for (const c of wanted.values()) perDay.set(c.date, round2((perDay.get(c.date) ?? 0) + c.hours));
    for (const [iso, total] of perDay) {
      if (total > DAY_HOURS_MAX + 0.001) {
        fail(`${weekdayOf(iso)} ${fmtDate(dateOfIso(iso))}: ${fmtHours(total)} in total — at most ${DAY_HOURS_MAX} hours per person per day`);
      }
    }

    const targets = new Map<string, ResolvedTarget>();
    const target = async (c: Cell) => {
      const k = rowKey(c.projectId, c.phaseId, c.taskId, c.billable);
      let t = targets.get(k);
      if (!t) {
        try {
          t = await resolveTarget(tx, who, c.projectId, c.phaseId, c.taskId);
        } catch (err) {
          if (err instanceof HttpError) fail(`Row ${c.rowNo}: ${err.message}`, err.status);
          throw err;
        }
        targets.set(k, t);
      }
      return t;
    };

    let created = 0;
    let updated = 0;
    let deleted = 0;
    const keep = new Set<number>();
    for (const c of wanted.values()) {
      const k = `${c.key}|${c.date}`;
      const matches = pool.get(k) ?? [];
      const [first, ...extra] = matches;
      if (first) {
        keep.add(first.id);
        for (const x of extra) {
          await tx.timesheet.delete({ where: { id: x.id } });
          await audit(user.email, "DELETE", "Timesheet", x.id, tx);
          deleted++;
        }
        const same = round2(Number(first.hours)) === c.hours && (first.notes ?? null) === c.notes && extra.length === 0;
        if (same) continue;
        await target(c); // project still open, person still on the team
        await tx.timesheet.update({ where: { id: first.id }, data: { hours: c.hours, notes: c.notes, status: "DRAFT" } });
        await audit(user.email, "UPDATE", "Timesheet", first.id, tx);
        updated++;
      } else {
        const t = await target(c);
        const row = await tx.timesheet.create({
          data: {
            userId: who.id, projectId: t.project.id, phaseId: t.phaseId, taskId: t.taskId, date: dateOfIso(c.date), hours: c.hours,
            billable: c.billable, notes: c.notes, status: "DRAFT", costRate: t.costRate,
          },
        });
        await audit(user.email, "CREATE", "Timesheet", row.id, tx);
        created++;
      }
    }
    for (const e of editable) {
      if (keep.has(e.id)) continue;
      const stillThere = await tx.timesheet.findUnique({ where: { id: e.id }, select: { id: true } });
      if (!stillThere) continue;
      await tx.timesheet.delete({ where: { id: e.id } });
      await audit(user.email, "DELETE", "Timesheet", e.id, tx);
      deleted++;
    }
    return { created, updated, deleted, userId: who.id };
  });
  const hours = round2([...wanted.values()].reduce((s, c) => s + c.hours, 0));
  return ok({ weekStart, ...result, draftHours: hours });
}

const weekRefSchema = z.object({ weekStart: day, userId: ref });

export async function submitWeek(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(weekRefSchema, body);
  const weekStart = weekStartOf(d.weekStart);
  const weekEnd = addDaysIso(weekStart, 6);
  const out = await prisma.$transaction(async (tx) => {
    const who = await targetUserFor(user, d.userId, tx);
    const entries = await tx.timesheet.findMany({
      where: { userId: who.id, status: { in: EDITABLE_TIMESHEET_STATUSES }, date: { gte: dateOfIso(weekStart), lte: dateOfIso(weekEnd) } },
      include: { project: { select: PROJECT_REF } },
    });
    if (!entries.length) fail("There are no draft hours to submit for this week — save your hours first", 409);
    const closed = [...new Set(entries.filter((e) => !isProjectOpen(e.project.status)).map((e) => e.project.code))];
    if (closed.length) fail(`${closed.join(", ")} ${closed.length === 1 ? "is" : "are"} closed — delete the hours booked on ${closed.length === 1 ? "it" : "them"} before submitting`, 409);
    const now = new Date();
    const claim = await tx.timesheet.updateMany({
      where: { id: { in: entries.map((e) => e.id) }, status: { in: EDITABLE_TIMESHEET_STATUSES } },
      data: { status: "SUBMITTED", submittedAt: now, rejectReason: null, approvedById: null, approvedAt: null },
    });
    if (claim.count !== entries.length) fail("Some hours changed while you were submitting — refresh and try again", 409);
    for (const e of entries) await audit(user.email, "SUBMIT", "Timesheet", e.id, tx);
    const byProject = new Map<number, { project: ProjectRef; hours: number }>();
    for (const e of entries) {
      const cur = byProject.get(e.projectId) ?? { project: e.project, hours: 0 };
      cur.hours = round2(cur.hours + Number(e.hours));
      byProject.set(e.projectId, cur);
    }
    return { who, count: entries.length, hours: round2(entries.reduce((s, e) => s + Number(e.hours), 0)), byProject: [...byProject.values()] };
  });
  // The project manager approves; a manager's own hours (or a project without one) go to Admin / Manager —
  // never back to the person whose hours they are.
  let fallback: number[] | null = null;
  for (const { project, hours } of out.byProject) {
    const note = {
      type: "APPROVAL",
      title: `Timesheet to approve: ${out.who.name} · ${project.code}`,
      body: `${fmtHours(hours)} for the week of ${fmtDate(dateOfIso(weekStart))}`,
      link: "/pm/timesheets?tab=approvals",
    };
    if (project.managerId && project.managerId !== out.who.id) {
      await notifyUsers([project.managerId], note);
      continue;
    }
    fallback ??= (await prisma.user.findMany({
      where: { role: { in: ["ADMIN", "MANAGER"] }, isActive: true, id: { not: out.who.id } },
      select: { id: true },
    })).map((x) => x.id);
    await notifyUsers(fallback, note);
  }
  return ok({ weekStart, submitted: out.count, hours: out.hours });
}

export async function recallWeek(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(weekRefSchema, body);
  const weekStart = weekStartOf(d.weekStart);
  const weekEnd = addDaysIso(weekStart, 6);
  const count = await prisma.$transaction(async (tx) => {
    const who = await targetUserFor(user, d.userId, tx);
    const entries = await tx.timesheet.findMany({
      where: { userId: who.id, status: "SUBMITTED", date: { gte: dateOfIso(weekStart), lte: dateOfIso(weekEnd) } },
      select: { id: true },
    });
    if (!entries.length) fail("Nothing from this week is waiting for approval — there is nothing to recall", 409);
    const claim = await tx.timesheet.updateMany({ where: { id: { in: entries.map((e) => e.id) }, status: "SUBMITTED" }, data: { status: "DRAFT", submittedAt: null } });
    if (claim.count !== entries.length) fail("Some hours were approved or rejected meanwhile — refresh and try again", 409);
    for (const e of entries) await audit(user.email, "RECALL", "Timesheet", e.id, tx);
    return entries.length;
  });
  return ok({ weekStart, recalled: count });
}

const decisionSchema = z.object({ ids: idList, reason: str(500) });

function decisionIds(body: Record<string, unknown>, routeId?: number): { ids: number[]; reason: string } {
  const d = parseBody(decisionSchema, body);
  const ids = routeId ? [routeId] : d.ids;
  if (!ids.length) fail("Select the timesheet entries", 400);
  return { ids, reason: d.reason ?? "" };
}

async function entriesForDecision(ids: number[], db: DbClient) {
  const rows = await db.timesheet.findMany({
    where: { id: { in: ids } },
    include: { project: { select: PROJECT_REF }, user: { select: { id: true, name: true } } },
  });
  if (rows.length !== ids.length) fail("Some timesheet entries were not found", 404);
  return rows;
}

export async function approveTimesheets(body: Record<string, unknown>, user: SessionUser, routeId?: number): Promise<Response> {
  const { ids } = decisionIds(body, routeId);
  const out = await prisma.$transaction(async (tx) => {
    const rows = await entriesForDecision(ids, tx);
    for (const e of rows) {
      if (!canApproveProjectTime(user, e.project)) fail(`Only the project manager of ${e.project.code} or an Admin / Manager can approve its hours`, 403);
      if (e.userId === user.id && user.role !== "ADMIN") fail("You can't approve your own hours — another approver must do it", 403);
      if (e.status !== "SUBMITTED") fail(`Entry #${e.id} is ${TIMESHEET_STATUS_LABEL[e.status].toLowerCase()} — only submitted hours can be approved`, 409);
    }
    const now = new Date();
    for (const e of rows) {
      // Hours booked before the person had a rate are costed at the member's rate at approval.
      let costRate = e.costRate === null ? null : Number(e.costRate);
      if (!isRateSet(costRate)) {
        const m = await tx.projectMember.findUnique({ where: { projectId_userId: { projectId: e.projectId, userId: e.userId } }, select: { costRatePerHour: true } });
        const current = round2(Number(m?.costRatePerHour ?? 0));
        costRate = isRateSet(current) ? current : costRate ?? 0;
      }
      const claim = await tx.timesheet.updateMany({
        where: { id: e.id, status: "SUBMITTED" },
        data: { status: "APPROVED", approvedById: user.id, approvedAt: now, rejectReason: null, costRate },
      });
      if (claim.count !== 1) fail("Some hours changed while you were approving — refresh and try again", 409);
      await audit(user.email, "APPROVE", "Timesheet", e.id, tx);
    }
    return rows;
  });
  await notifyOwners(out, user, "approved");
  return ok({ approved: out.length, hours: round2(out.reduce((s, e) => s + Number(e.hours), 0)) });
}

export async function rejectTimesheets(body: Record<string, unknown>, user: SessionUser, routeId?: number): Promise<Response> {
  const { ids, reason } = decisionIds(body, routeId);
  if (reason.length < 3) fail("Give a reason so the person knows what to fix");
  const out = await prisma.$transaction(async (tx) => {
    const rows = await entriesForDecision(ids, tx);
    for (const e of rows) {
      if (!canApproveProjectTime(user, e.project)) fail(`Only the project manager of ${e.project.code} or an Admin / Manager can reject its hours`, 403);
      if (e.userId === user.id && user.role !== "ADMIN") fail("You can't decide on your own hours — another approver must do it", 403);
      if (e.status === "APPROVED") {
        // Reversing an approval changes booked labour cost: Admin / Manager only, and never on a closed project.
        if (!isPmAdmin(user)) fail("Only an Admin or Manager can reverse an approval", 403);
        if (!isProjectOpen(e.project.status)) fail(`${e.project.code} is closed — its approved hours are final`, 409);
      } else if (e.status !== "SUBMITTED") {
        fail(`Entry #${e.id} is ${TIMESHEET_STATUS_LABEL[e.status].toLowerCase()} — only submitted hours can be rejected`, 409);
      }
    }
    for (const e of rows) {
      const claim = await tx.timesheet.updateMany({
        where: { id: e.id, status: e.status },
        data: { status: "REJECTED", rejectReason: e.status === "APPROVED" ? `Approval reversed: ${reason}` : reason, approvedById: user.id, approvedAt: new Date() },
      });
      if (claim.count !== 1) fail("Some hours changed while you were rejecting — refresh and try again", 409);
      await audit(user.email, e.status === "APPROVED" ? "REVERSE_APPROVAL" : "REJECT", "Timesheet", e.id, tx);
    }
    return rows;
  });
  await notifyOwners(out, user, "rejected", reason);
  return ok({ rejected: out.length });
}

async function notifyOwners(
  rows: { userId: number; hours: unknown; date: Date; project: ProjectRef }[],
  actor: SessionUser,
  verb: "approved" | "rejected",
  reason?: string,
) {
  const byUser = new Map<number, { hours: number; codes: Set<string>; weeks: Set<string> }>();
  for (const e of rows) {
    if (e.userId === actor.id) continue;
    const cur = byUser.get(e.userId) ?? { hours: 0, codes: new Set<string>(), weeks: new Set<string>() };
    cur.hours = round2(cur.hours + Number(e.hours));
    cur.codes.add(e.project.code);
    cur.weeks.add(weekStartIso(isoOf(e.date)));
    byUser.set(e.userId, cur);
  }
  for (const [userId, info] of byUser) {
    const week = [...info.weeks].sort()[0];
    await notifyUsers([userId], {
      type: verb === "approved" ? "INFO" : "APPROVAL",
      title: `Timesheet ${verb}: ${fmtHours(info.hours)} · ${[...info.codes].join(", ")}`,
      body: verb === "rejected" ? `${actor.name}: ${reason}` : `Approved by ${actor.name}`,
      link: `/pm/timesheets?week=${week}`,
    });
  }
}

/* ───────── jobcard links ───────── */

type LinkedJobcard = { id: number; number: string; status: string; projectId: number | null; projectNumber: string | null };

/** Jobcards of the projects: linked by projectId, or legacy ones whose projectNumber equals a project code. */
async function jobcardProjectMap(projects: { id: number; code: string }[], db: DbClient): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!projects.length) return out;
  const direct = await db.jobcard.findMany({ where: { projectId: { in: projects.map((p) => p.id) } }, select: { id: true, projectId: true } });
  for (const j of direct) out.set(j.id, j.projectId!);
  const byCode = new Map(projects.map((p) => [normalizeProjectNo(p.code), p.id]));
  const legacy = await db.jobcard.findMany({
    where: {
      projectId: null,
      projectNumber: { not: null },
      ...(projects.length <= 50 ? { OR: projects.map((p) => ({ projectNumber: { contains: p.code } })) } : {}),
    },
    select: { id: true, projectNumber: true },
  });
  for (const j of legacy) {
    const pid = byCode.get(normalizeProjectNo(j.projectNumber));
    if (pid) out.set(j.id, pid);
  }
  return out;
}

async function linkedJobcardsOf(p: { id: number; code: string }, db: DbClient): Promise<LinkedJobcard[]> {
  const map = await jobcardProjectMap([p], db);
  if (!map.size) return [];
  return db.jobcard.findMany({
    where: { id: { in: [...map.keys()] } },
    select: { id: true, number: true, status: true, projectId: true, projectNumber: true },
    orderBy: { id: "asc" },
  });
}

const linkSchema = z.object({ jobcardIds: idList, matchLegacy: flag });

export async function linkJobcards(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(linkSchema, body);
  const linked = await prisma.$transaction(async (tx) => {
    const p = await projectRef(id, tx);
    assertManage(user, p);
    assertOpen(p);
    // Under requireProjectApproval work goes on a project once it is approved — as for a new work
    // order (assertProjectExecutable), so linking an existing one is no way round it.
    if (p.status === "PLANNING" && (await getControls(tx)).requireProjectApproval) {
      const gate = await tx.project.findUnique({ where: { id }, select: { approvedAt: true } });
      if (!gate?.approvedAt) fail(`Project ${p.code} is not approved yet — link work orders once it is approved`, 409);
    }
    const scope = await jobcardWhereForUser(user, tx);
    const ids = new Set(d.jobcardIds);
    if (d.matchLegacy) {
      const legacy = await tx.jobcard.findMany({
        where: { AND: [scope, { projectId: null, projectNumber: { contains: p.code } }] },
        select: { id: true, projectNumber: true, status: true },
      });
      for (const j of legacy) if (normalizeProjectNo(j.projectNumber) === normalizeProjectNo(p.code) && j.status !== "CANCELLED") ids.add(j.id);
    }
    if (!ids.size) fail(d.matchLegacy ? `No unlinked jobcard carries project number ${p.code}` : "Select at least one jobcard to link", 422);
    const rows = await tx.jobcard.findMany({
      where: { AND: [{ id: { in: [...ids] } }, scope] },
      select: { id: true, number: true, status: true, projectId: true, projectNumber: true, project: { select: { code: true } } },
    });
    if (rows.length !== ids.size) fail("Some jobcards were not found or are not assigned to you", 404);
    for (const j of rows) {
      if (j.projectId && j.projectId !== p.id) fail(`${j.number} is already linked to ${j.project?.code ?? "another project"} — unlink it there first`, 409);
      if (j.status === "CANCELLED") fail(`${j.number} is cancelled — it can't be linked`, 409);
    }
    let count = 0;
    for (const j of rows) {
      if (j.projectId === p.id) continue;
      await tx.jobcard.update({ where: { id: j.id }, data: { projectId: p.id, projectNumber: j.projectNumber ?? p.code } });
      await audit(user.email, "LINK_PROJECT", "Jobcard", j.id, tx, { userId: user.id, details: { project: p.code, projectId: p.id, jobcard: j.number } });
      count++;
    }
    return count;
  });
  return ok({ id, linked });
}

export async function unlinkJobcards(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(linkSchema, body);
  if (!d.jobcardIds.length) fail("Select the jobcards to unlink", 400);
  const unlinked = await prisma.$transaction(async (tx) => {
    const p = await projectRef(id, tx);
    assertManage(user, p);
    assertOpen(p);
    const scope = await jobcardWhereForUser(user, tx);
    const rows = await tx.jobcard.findMany({
      where: { AND: [{ id: { in: d.jobcardIds } }, scope] },
      select: { id: true, number: true, projectId: true, projectNumber: true },
    });
    const own = rows.filter((j) => j.projectId === p.id || (j.projectId === null && normalizeProjectNo(j.projectNumber) === normalizeProjectNo(p.code)));
    if (own.length !== d.jobcardIds.length) fail("Some jobcards are not linked to this project or are not assigned to you", 404);
    for (const j of own) {
      await tx.jobcard.update({
        where: { id: j.id },
        data: { projectId: null, ...(normalizeProjectNo(j.projectNumber) === normalizeProjectNo(p.code) ? { projectNumber: null } : {}) },
      });
      await audit(user.email, "UNLINK_PROJECT", "Jobcard", j.id, tx, { userId: user.id, details: { project: p.code, projectId: p.id, jobcard: j.number } });
    }
    return own.length;
  });
  return ok({ id, unlinked });
}

export async function jobcardCandidates(id: number, user: SessionUser) {
  const p = await projectRef(id, prisma);
  assertManage(user, p); // the picker serves the link action, which is for the project's managers
  const scope = await jobcardWhereForUser(user);
  const rows = await prisma.jobcard.findMany({
    where: { AND: [scope, { projectId: null, status: { not: "CANCELLED" } }] },
    select: {
      id: true, number: true, date: true, status: true, itemDescription: true, projectNumber: true, qtyOrdered: true, qtyProduced: true,
      party: { select: { name: true } },
    },
    orderBy: { id: "desc" },
    take: 300,
  });
  const code = normalizeProjectNo(p.code);
  return rows
    .map((j) => ({
      id: j.id, number: j.number, date: isoOf(j.date), status: j.status, item: j.itemDescription, customer: j.party?.name ?? null,
      projectNumber: j.projectNumber, legacyMatch: normalizeProjectNo(j.projectNumber) === code,
      qtyOrdered: Number(j.qtyOrdered), qtyProduced: Number(j.qtyProduced),
    }))
    .sort((a, b) => Number(b.legacyMatch) - Number(a.legacyMatch));
}

/* ───────── expense links ───────── */

const expenseLinkSchema = z.object({ expenseIds: idList });

function assertExpenseAccess(user: SessionUser) {
  if (!can(user.role, "expenses", "read")) fail("Your role can't see expenses, so it can't book them to a project", 403);
}

export async function linkExpenses(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertExpenseAccess(user);
  const d = parseBody(expenseLinkSchema, body);
  if (!d.expenseIds.length) fail("Select at least one expense", 422);
  const linked = await prisma.$transaction(async (tx) => {
    const p = await projectRef(id, tx);
    assertManage(user, p);
    assertOpen(p);
    const rows = await tx.expense.findMany({ where: { id: { in: d.expenseIds } }, select: { id: true, number: true, projectId: true, project: { select: { code: true } } } });
    if (rows.length !== d.expenseIds.length) fail("Some expenses were not found", 404);
    for (const e of rows) {
      if (e.projectId && e.projectId !== p.id) fail(`${e.number} is already booked to ${e.project?.code ?? "another project"}`, 409);
    }
    let count = 0;
    for (const e of rows) {
      if (e.projectId === p.id) continue;
      await tx.expense.update({ where: { id: e.id }, data: { projectId: p.id } });
      await audit(user.email, "LINK_PROJECT", "Expense", e.id, tx, { userId: user.id, details: { project: p.code, projectId: p.id, expense: e.number } });
      count++;
    }
    return count;
  });
  return ok({ id, linked });
}

export async function unlinkExpenses(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  assertExpenseAccess(user);
  const d = parseBody(expenseLinkSchema, body);
  if (!d.expenseIds.length) fail("Select the expenses to remove", 400);
  const unlinked = await prisma.$transaction(async (tx) => {
    const p = await projectRef(id, tx);
    assertManage(user, p);
    assertOpen(p);
    const rows = await tx.expense.findMany({ where: { id: { in: d.expenseIds }, projectId: p.id }, select: { id: true } });
    if (rows.length !== d.expenseIds.length) fail("Some expenses are not booked to this project", 404);
    for (const e of rows) {
      await tx.expense.update({ where: { id: e.id }, data: { projectId: null } });
      await audit(user.email, "UNLINK_PROJECT", "Expense", e.id, tx, { userId: user.id, details: { project: p.code, projectId: p.id } });
    }
    return rows.length;
  });
  return ok({ id, unlinked });
}

export async function expenseCandidates(id: number, user: SessionUser) {
  assertExpenseAccess(user);
  assertManage(user, await projectRef(id, prisma));
  const rows = await prisma.expense.findMany({
    where: { projectId: null },
    select: { id: true, number: true, date: true, category: true, description: true, amount: true, taxAmount: true, party: { select: { name: true } } },
    orderBy: { date: "desc" },
    take: 200,
  });
  return rows.map((e) => ({
    id: e.id, number: e.number, date: isoOf(e.date), category: e.category, description: e.description,
    amount: round2(Number(e.amount)), taxAmount: round2(Number(e.taxAmount)), party: e.party?.name ?? null,
  }));
}

/* ───────── cost roll-up ───────── */

export type ProjectActuals = {
  labour: number; approvedHours: number; uncostedHours: number; pendingHours: number; draftHours: number; rejectedHours: number;
  billableHours: number; billableValue: number;
  material: number; materialLines: number; unvaluedItems: number;
  other: number; otherCount: number;
  total: number;
};
export type MaterialLine = {
  projectId: number; itemId: number; itemCode: string; itemName: string; uom: string | null; qty: number; rate: number; value: number;
  source: "ISSUE_SLIP" | "PRODUCTION"; docId: number; docNo: string; jobcardId: number; jobcardNo: string;
};
export type LabourLine = { projectId: number; userId: number; userName: string; approvedHours: number; cost: number; pendingHours: number; draftHours: number; billableHours: number; rateSeen: number[] };
export type OtherLine = { projectId: number; id: number; number: string; date: string; category: string; description: string; amount: number; taxAmount: number };
export type CostDetail = { actuals: Map<number, ProjectActuals>; material: MaterialLine[]; labour: LabourLine[]; other: OtherLine[] };

const emptyActuals = (): ProjectActuals => ({
  labour: 0, approvedHours: 0, uncostedHours: 0, pendingHours: 0, draftHours: 0, rejectedHours: 0, billableHours: 0, billableValue: 0,
  material: 0, materialLines: 0, unvaluedItems: 0, other: 0, otherCount: 0, total: 0,
});

/** Valuation rate like the perpetual-inventory postings: GRN weighted average → purchase rate → standard cost. */
export async function itemRates(itemIds: number[], db: DbClient = prisma): Promise<Map<number, number>> {
  const ids = [...new Set(itemIds)];
  const out = new Map<number, number>();
  if (!ids.length) return out;
  const [grn, items] = await Promise.all([
    db.grnLine.findMany({
      where: { itemId: { in: ids }, qtyAccepted: { gt: 0 }, rate: { gt: 0 }, grn: { status: "ACCEPTED" } },
      select: { itemId: true, qtyAccepted: true, rate: true },
    }),
    db.item.findMany({ where: { id: { in: ids } }, select: { id: true, purchaseRate: true, standardCost: true } }),
  ]);
  const avg = new Map<number, { q: number; v: number }>();
  for (const l of grn) {
    const cur = avg.get(l.itemId) ?? { q: 0, v: 0 };
    cur.q += Number(l.qtyAccepted);
    cur.v += Number(l.qtyAccepted) * Number(l.rate ?? 0);
    avg.set(l.itemId, cur);
  }
  for (const it of items) {
    const g = avg.get(it.id);
    if (g && g.q > 0 && g.v > 0) out.set(it.id, Math.round((g.v / g.q) * 10000) / 10000);
    else if (Number(it.purchaseRate ?? 0) > 0) out.set(it.id, Number(it.purchaseRate));
    else if (Number(it.standardCost ?? 0) > 0) out.set(it.id, Number(it.standardCost));
    else out.set(it.id, 0);
  }
  return out;
}

const ISSUE_OUT = "ISSUE_SLIP_OUT";
const ISSUE_BACK = "ISSUE_SLIP_RETURN";
const PRODUCTION_CONSUME = ["PRODUCTION_CONSUME", "PRODUCTION_REWORK_CONSUME"];

/**
 * Actual cost of each project (see the header comment) with the lines behind it. Pass `detail` to keep
 * the material / labour / other lines (project page); lists only need the totals.
 */
export async function projectCosts(projects: { id: number; code: string }[], db: DbClient = prisma, detail = false): Promise<CostDetail> {
  const actuals = new Map<number, ProjectActuals>(projects.map((p) => [p.id, emptyActuals()]));
  const material: MaterialLine[] = [];
  const labour: LabourLine[] = [];
  const other: OtherLine[] = [];
  if (!projects.length) return { actuals, material, labour, other };
  const ids = projects.map((p) => p.id);

  // Labour: approved hours at the cost rate booked with each entry.
  const [entries, members] = await Promise.all([
    db.timesheet.findMany({
      where: { projectId: { in: ids } },
      select: { projectId: true, userId: true, hours: true, costRate: true, status: true, billable: true, user: { select: { name: true } } },
    }),
    db.projectMember.findMany({ where: { projectId: { in: ids } }, select: { projectId: true, userId: true, billRatePerHour: true } }),
  ]);
  const billRate = new Map(members.map((m) => [`${m.projectId}|${m.userId}`, m.billRatePerHour === null ? null : Number(m.billRatePerHour)]));
  const labourByUser = new Map<string, LabourLine>();
  for (const e of entries) {
    const a = actuals.get(e.projectId)!;
    const hours = Number(e.hours);
    const key = `${e.projectId}|${e.userId}`;
    const line = labourByUser.get(key) ?? { projectId: e.projectId, userId: e.userId, userName: e.user.name, approvedHours: 0, cost: 0, pendingHours: 0, draftHours: 0, billableHours: 0, rateSeen: [] };
    if (e.status === "APPROVED") {
      const rate = e.costRate === null ? null : Number(e.costRate);
      // Approved without any cost rate (none was ever set for the person): flagged, counted as ₹0.
      if (!isRateSet(rate)) a.uncostedHours = round2(a.uncostedHours + hours);
      const cost = round2(hours * (rate ?? 0));
      a.labour = round2(a.labour + cost);
      a.approvedHours = round2(a.approvedHours + hours);
      line.approvedHours = round2(line.approvedHours + hours);
      line.cost = round2(line.cost + cost);
      if (isRateSet(rate) && !line.rateSeen.includes(rate)) line.rateSeen.push(rate);
      if (e.billable) {
        a.billableHours = round2(a.billableHours + hours);
        line.billableHours = round2(line.billableHours + hours);
        const br = billRate.get(key);
        if (br) a.billableValue = round2(a.billableValue + hours * br);
      }
    } else if (e.status === "SUBMITTED") {
      a.pendingHours = round2(a.pendingHours + hours);
      line.pendingHours = round2(line.pendingHours + hours);
    } else if (e.status === "DRAFT") {
      a.draftHours = round2(a.draftHours + hours);
      line.draftHours = round2(line.draftHours + hours);
    } else {
      a.rejectedHours = round2(a.rejectedHours + hours);
    }
    labourByUser.set(key, line);
  }
  if (detail) labour.push(...[...labourByUser.values()].sort((x, y) => y.cost - x.cost || y.approvedHours - x.approvedHours));

  // Material: stock issued to the projects' jobcards.
  const jcProject = await jobcardProjectMap(projects, db);
  const jcIds = [...jcProject.keys()];
  if (jcIds.length) {
    const [slips, batches, bay, jobcards] = await Promise.all([
      db.issueSlip.findMany({ where: { jobcardId: { in: jcIds }, status: { in: ["ISSUED", "CONSUMED"] } }, select: { id: true, number: true, jobcardId: true } }),
      db.productionBatch.findMany({ where: { jobcardId: { in: jcIds }, status: "COMPLETED" }, select: { id: true, number: true, jobcardId: true } }),
      db.warehouse.findFirst({ where: { code: "WH-BAY" }, select: { id: true } }),
      db.jobcard.findMany({ where: { id: { in: jcIds } }, select: { id: true, number: true } }),
    ]);
    const jcNo = new Map(jobcards.map((j) => [j.id, j.number]));
    const [slipMoves, batchMoves] = await Promise.all([
      slips.length
        ? db.stockLedger.findMany({ where: { refType: { in: [ISSUE_OUT, ISSUE_BACK] }, refId: { in: slips.map((s) => s.id) } }, select: { refType: true, refId: true, itemId: true, qtyIn: true, qtyOut: true } })
        : Promise.resolve([]),
      batches.length
        ? db.stockLedger.findMany({
          where: { refType: { in: PRODUCTION_CONSUME }, refId: { in: batches.map((b) => b.id) }, ...(bay ? { warehouseId: { not: bay.id } } : {}) },
          select: { refId: true, itemId: true, qtyOut: true },
        })
        : Promise.resolve([]),
    ]);
    type Acc = { projectId: number; itemId: number; qty: number; source: MaterialLine["source"]; docId: number; docNo: string; jobcardId: number };
    const acc = new Map<string, Acc>();
    const add = (projectId: number, itemId: number, qty: number, source: MaterialLine["source"], docId: number, docNo: string, jobcardId: number) => {
      const k = `${source}|${docId}|${itemId}`;
      const cur = acc.get(k) ?? { projectId, itemId, qty: 0, source, docId, docNo, jobcardId };
      cur.qty = Math.round((cur.qty + qty) * 1000) / 1000;
      acc.set(k, cur);
    };
    const slipById = new Map(slips.map((s) => [s.id, s]));
    for (const m of slipMoves) {
      const s = slipById.get(m.refId!);
      if (!s?.jobcardId) continue;
      const pid = jcProject.get(s.jobcardId)!;
      const qty = m.refType === ISSUE_OUT ? Number(m.qtyOut) : -Number(m.qtyIn);
      add(pid, m.itemId, qty, "ISSUE_SLIP", s.id, s.number, s.jobcardId);
    }
    const batchById = new Map(batches.map((b) => [b.id, b]));
    for (const m of batchMoves) {
      const b = batchById.get(m.refId!);
      if (!b?.jobcardId) continue;
      add(jcProject.get(b.jobcardId)!, m.itemId, Number(m.qtyOut), "PRODUCTION", b.id, b.number, b.jobcardId);
    }
    const lines = [...acc.values()].filter((l) => Math.abs(l.qty) > 0.0005);
    const rates = await itemRates(lines.map((l) => l.itemId), db);
    const items = detail
      ? new Map((await db.item.findMany({ where: { id: { in: [...new Set(lines.map((l) => l.itemId))] } }, select: { id: true, code: true, name: true, uom: { select: { code: true } } } })).map((i) => [i.id, i]))
      : new Map<number, { code: string; name: string; uom: { code: string } | null }>();
    const unvalued = new Map<number, Set<number>>();
    for (const l of lines) {
      const rate = rates.get(l.itemId) ?? 0;
      const value = round2(l.qty * rate);
      const a = actuals.get(l.projectId)!;
      a.material = round2(a.material + value);
      a.materialLines += 1;
      if (rate <= 0) unvalued.set(l.projectId, new Set([...(unvalued.get(l.projectId) ?? []), l.itemId]));
      if (detail) {
        const it = items.get(l.itemId);
        material.push({
          projectId: l.projectId, itemId: l.itemId, itemCode: it?.code ?? `#${l.itemId}`, itemName: it?.name ?? "", uom: it?.uom?.code ?? null,
          qty: l.qty, rate, value, source: l.source, docId: l.docId, docNo: l.docNo, jobcardId: l.jobcardId, jobcardNo: jcNo.get(l.jobcardId) ?? "",
        });
      }
    }
    for (const [pid, set] of unvalued) actuals.get(pid)!.unvaluedItems = set.size;
  }

  // Other: expenses booked to the project, before (recoverable) input GST.
  const expenses = await db.expense.findMany({
    where: { projectId: { in: ids } },
    select: { id: true, projectId: true, number: true, date: true, category: true, description: true, amount: true, taxAmount: true },
    orderBy: { date: "asc" },
  });
  for (const e of expenses) {
    const a = actuals.get(e.projectId!)!;
    a.other = round2(a.other + Number(e.amount));
    a.otherCount += 1;
    if (detail) {
      other.push({ projectId: e.projectId!, id: e.id, number: e.number, date: isoOf(e.date), category: e.category, description: e.description, amount: round2(Number(e.amount)), taxAmount: round2(Number(e.taxAmount)) });
    }
  }

  for (const a of actuals.values()) a.total = round2(a.material + a.labour + a.other);
  return { actuals, material, labour, other };
}

/* ───────── read models ───────── */

const userRef = { select: { id: true, name: true } } as const;

export type ProjectRow = {
  id: number; code: string; name: string; status: string; priority: string; location: string | null;
  partyId: number | null; partyName: string | null; managerId: number | null; managerName: string | null;
  salesOrderId: number | null; salesOrderNo: string | null; startDate: string | null; endDate: string | null; completedAt: string | null;
  progress: number; contractValue: number;
  budget: { material: number; labour: number; other: number; total: number };
  actual: ProjectActuals;
  usedPct: number | null; margin: number | null;
  tasks: { total: number; open: number; done: number; overdue: number };
  risk: string[]; health: string; canManage: boolean; isMember: boolean;
  /** Round 3 derived lifecycle stage (projectStage) and its label. */
  stage: string; stageLabel: string; revisedEndDate: string | null;
};

function budgetOf(p: { budgetMaterial: unknown; budgetLabour: unknown; budgetOther: unknown }) {
  const material = round2(Number(p.budgetMaterial));
  const labour = round2(Number(p.budgetLabour));
  const otherB = round2(Number(p.budgetOther));
  return { material, labour, other: otherB, total: round2(material + labour + otherB) };
}

/** Every project with progress, budget vs actual and health (lists, dashboard, API). */
export async function listProjectRows(user: SessionUser, where: Prisma.ProjectWhereInput = {}, db: DbClient = prisma): Promise<ProjectRow[]> {
  const projects = await db.project.findMany({
    where,
    orderBy: [{ id: "desc" }],
    include: {
      party: { select: { id: true, name: true } },
      manager: userRef,
      salesOrder: { select: { id: true, number: true } },
      phases: { select: { id: true, status: true, progressPct: true } },
      tasks: { select: { status: true, plannedHours: true, phaseId: true, dueDate: true } },
      members: { select: { userId: true } },
    },
  });
  const { actuals } = await projectCosts(projects.map((p) => ({ id: p.id, code: p.code })), db);
  const today = todayISO();
  return projects.map((p) => {
    const tasks = p.tasks.map((t) => ({ status: t.status, plannedHours: t.plannedHours === null ? null : Number(t.plannedHours), phaseId: t.phaseId, dueDate: t.dueDate }));
    const budget = budgetOf(p);
    const actual = actuals.get(p.id) ?? emptyActuals();
    const risk = riskReasons({ status: p.status, endDate: effectiveEndDate(p), totalBudget: budget.total, totalActual: actual.total }, today);
    const contractValue = round2(Number(p.contractValue));
    const stage = projectStage(p);
    return {
      id: p.id, code: p.code, name: p.name, status: p.status, priority: p.priority, location: p.location,
      stage, stageLabel: PROJECT_STAGE_LABELS[stage], revisedEndDate: isoOf(p.revisedEndDate) || null,
      partyId: p.partyId, partyName: p.party?.name ?? null, managerId: p.managerId, managerName: p.manager?.name ?? null,
      salesOrderId: p.salesOrderId, salesOrderNo: p.salesOrder?.number ?? null,
      startDate: isoOf(p.startDate) || null, endDate: isoOf(p.endDate) || null, completedAt: p.completedAt ? p.completedAt.toISOString() : null,
      progress: projectProgress(p.status, p.phases.map((ph) => ({ id: ph.id, status: ph.status, progressPct: ph.progressPct })), tasks),
      contractValue, budget, actual,
      usedPct: budget.total > 0 ? Math.round((actual.total / budget.total) * 100) : null,
      margin: contractValue > 0 ? round2(contractValue - actual.total) : null,
      tasks: {
        total: tasks.filter((t) => t.status !== "CANCELLED").length,
        open: tasks.filter((t) => isTaskOpen(t.status)).length,
        done: tasks.filter((t) => t.status === "DONE").length,
        overdue: tasks.filter((t) => isTaskOverdue(t, today)).length,
      },
      risk, health: healthLabel(risk, p.status), canManage: canManageProject(user, p), isMember: p.members.some((m) => m.userId === user.id),
    };
  });
}

/** Strip money the viewer may not see: individual cost / bill rates stay with managers. */
function rateVisible(user: SessionUser, p: { managerId: number | null; createdById: number | null }): boolean {
  return canManageProject(user, p);
}

export type JobcardSummary = {
  id: number; number: string; date: string; status: string; workStatus: string; item: string; customer: string | null;
  qtyOrdered: number; qtyProduced: number; opsDone: number; opsTotal: number; progress: number; legacy: boolean; material: number;
};

/** Everything the project page shows. */
export async function getProjectDetail(id: number, user: SessionUser, db: DbClient = prisma) {
  const p = await db.project.findUnique({
    where: { id },
    include: {
      party: { select: { id: true, name: true, code: true } },
      manager: userRef,
      salesOrder: { select: { id: true, number: true, status: true, total: true, subtotal: true } },
      phases: { orderBy: [{ sequence: "asc" }, { id: "asc" }] },
      tasks: {
        orderBy: [{ sequence: "asc" }, { id: "asc" }],
        include: { assignee: userRef, dependsOn: { select: { id: true, title: true, status: true } } },
      },
      members: { orderBy: [{ createdAt: "asc" }], include: { user: { select: { id: true, name: true, email: true, role: true, isActive: true } } } },
    },
  });
  if (!p) return null;
  const today = todayISO();
  const ref = { id: p.id, code: p.code, name: p.name, status: p.status, managerId: p.managerId, createdById: p.createdById };
  const manage = canManageProject(user, ref);
  const member = p.members.some((m) => m.userId === user.id);
  const editTasks = manage || (can(user.role, "pm", "write") && member);
  const showRates = rateVisible(user, ref);
  const open = isProjectOpen(p.status);

  // Round 3 lifecycle: derived stage, approval, baseline, closure checklist and the allowed actions.
  const stage = projectStage(p);
  const controls = await getControls(db);
  const peopleIds = [p.submittedById, p.approvedById, p.closedById].filter((x): x is number => typeof x === "number");
  const people = new Map(
    peopleIds.length ? (await db.user.findMany({ where: { id: { in: peopleIds } }, select: { id: true, name: true } })).map((x) => [x.id, x.name] as const) : [],
  );
  const approver = stage === "PENDING_APPROVAL" ? await hasGrant(user, "APPROVE_PROJECT", db) : false;
  const selfSubmitted = p.submittedById === user.id && user.role !== "ADMIN";
  const actions = projectActionsForStage(p, { approvalRequired: controls.requireProjectApproval }).filter((a) => {
    if (a === "approve") return approver && !selfSubmitted;
    if (a === "reject") return approver;
    if (a === "reopen") return isPmAdmin(user);
    return manage;
  });
  // The checklist reads many modules' documents: a failure there degrades the panel, not the page.
  let closure: ClosureEligibility | null = null;
  let closureError: string | null = null;
  if ((p.status === "ACTIVE" || p.status === "ON_HOLD" || p.status === "COMPLETED") && !p.closedAt) {
    try {
      closure = await closureEligibility(p.id, db);
    } catch (e) {
      closureError = e instanceof Error ? e.message : String(e);
      console.error(`closureEligibility(${p.code}) failed:`, e);
    }
  }
  // A project put on hold before it started shows on its planning step (resume returns it there under the flag).
  const heldFrom = p.status === "ON_HOLD" && (await heldFromPlanning(p.id, db))
    ? projectStage({ status: "PLANNING", submittedAt: p.submittedAt, approvedAt: p.approvedAt, rejectedAt: p.rejectedAt })
    : null;
  const baselineBudget = parseBaselineBudget(p.baselineBudget);

  const costs = await projectCosts([{ id: p.id, code: p.code }], db, true);
  const actual = costs.actuals.get(p.id) ?? emptyActuals();
  const budget = budgetOf(p);

  // Hours per task (all non-rejected entries) for "logged vs planned".
  const loggedByTask = new Map<number, number>();
  const taskHours = await db.timesheet.groupBy({ by: ["taskId"], where: { projectId: id, taskId: { not: null }, status: { not: "REJECTED" } }, _sum: { hours: true } });
  for (const t of taskHours) if (t.taskId) loggedByTask.set(t.taskId, round2(Number(t._sum.hours ?? 0)));

  const tasks = p.tasks.map((t) => ({
    id: t.id, title: t.title, description: t.description, phaseId: t.phaseId, status: t.status, priority: t.priority,
    assigneeId: t.assigneeId, assigneeName: t.assignee?.name ?? null, startDate: isoOf(t.startDate) || null, dueDate: isoOf(t.dueDate) || null,
    plannedHours: t.plannedHours === null ? null : Number(t.plannedHours), loggedHours: loggedByTask.get(t.id) ?? 0,
    dependsOnId: t.dependsOnId, dependsOnTitle: t.dependsOn?.title ?? null, dependsOnStatus: t.dependsOn?.status ?? null,
    overdue: isTaskOverdue(t, today), sequence: t.sequence, completedAt: t.completedAt ? t.completedAt.toISOString() : null,
    canUpdateStatus: open && (editTasks || t.assigneeId === user.id), canCancel: open && editTasks,
  }));
  const progressTasks = tasks.map((t) => ({ status: t.status, plannedHours: t.plannedHours, phaseId: t.phaseId }));
  const phases = p.phases.map((ph) => {
    const own = progressTasks.filter((t) => t.phaseId === ph.id);
    const prog = phaseProgress({ status: ph.status, progressPct: ph.progressPct }, own);
    return {
      id: ph.id, name: ph.name, description: ph.description, sequence: ph.sequence, status: ph.status,
      startDate: isoOf(ph.startDate) || null, endDate: isoOf(ph.endDate) || null, progressPct: ph.progressPct,
      progress: prog.pct, basis: prog.basis as ProgressBasis, taskCount: prog.total, doneCount: prog.done, plannedHours: prog.totalHours,
      completedAt: ph.completedAt ? ph.completedAt.toISOString() : null,
      late: Boolean(ph.endDate) && isoOf(ph.endDate) < today && ph.status !== "COMPLETED",
    };
  });
  const unphased = derivedProgress(progressTasks.filter((t) => !t.phaseId));

  // Jobcards with their progress and the material they drew.
  const jcMap = await jobcardProjectMap([{ id: p.id, code: p.code }], db);
  const jcRows = jcMap.size
    ? await db.jobcard.findMany({
      where: { id: { in: [...jcMap.keys()] } },
      select: {
        id: true, number: true, date: true, status: true, workStatus: true, itemDescription: true, qtyOrdered: true, qtyProduced: true, projectId: true,
        party: { select: { name: true } }, operations: { select: { status: true } },
      },
      orderBy: { id: "asc" },
    })
    : [];
  const materialByJc = new Map<number, number>();
  for (const l of costs.material) materialByJc.set(l.jobcardId, round2((materialByJc.get(l.jobcardId) ?? 0) + l.value));
  const jobcards: JobcardSummary[] = jcRows.map((j) => {
    const opsTotal = j.operations.filter((o) => o.status !== "SKIPPED").length;
    const opsDone = j.operations.filter((o) => o.status === "COMPLETED").length;
    const ordered = Number(j.qtyOrdered);
    const produced = Number(j.qtyProduced);
    const progress = j.status === "COMPLETED" ? 100
      : opsTotal > 0 ? Math.round((opsDone / opsTotal) * 100)
        : ordered > 0 ? Math.min(100, Math.round((produced / ordered) * 100)) : 0;
    return {
      id: j.id, number: j.number, date: isoOf(j.date), status: j.status, workStatus: j.workStatus, item: j.itemDescription,
      customer: j.party?.name ?? null, qtyOrdered: ordered, qtyProduced: produced, opsDone, opsTotal, progress,
      legacy: j.projectId === null, material: materialByJc.get(j.id) ?? 0,
    };
  });

  // Team with booked hours.
  const labourByUser = new Map(costs.labour.map((l) => [l.userId, l]));
  const openTasksByUser = new Map<number, number>();
  for (const t of tasks) if (t.assigneeId && isTaskOpen(t.status)) openTasksByUser.set(t.assigneeId, (openTasksByUser.get(t.assigneeId) ?? 0) + 1);
  const members = p.members.map((m) => {
    const l = labourByUser.get(m.userId);
    return {
      id: m.id, userId: m.userId, name: m.user.name, email: m.user.email, role: m.role, userRole: m.user.role, active: m.user.isActive,
      isManager: m.userId === p.managerId,
      costRatePerHour: showRates ? round2(Number(m.costRatePerHour)) : null,
      billRatePerHour: showRates && m.billRatePerHour !== null ? round2(Number(m.billRatePerHour)) : null,
      approvedHours: l?.approvedHours ?? 0, pendingHours: l?.pendingHours ?? 0, draftHours: l?.draftHours ?? 0,
      labourCost: showRates ? l?.cost ?? 0 : null, openTasks: openTasksByUser.get(m.userId) ?? 0,
    };
  });
  // People who booked hours but have left the team still show in the labour breakdown. A person's cost
  // (÷ their hours = their rate) is for managers only, like the rates themselves.
  const labour = costs.labour.map((l) => ({
    userId: l.userId, name: l.userName, approvedHours: l.approvedHours, pendingHours: l.pendingHours, draftHours: l.draftHours,
    billableHours: l.billableHours, cost: showRates ? l.cost : null,
    rate: showRates && l.rateSeen.length === 1 ? l.rateSeen[0] : null, mixedRates: showRates && l.rateSeen.length > 1,
  }));

  const recentEntries = await db.timesheet.findMany({
    where: { projectId: id },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: 200,
    include: { user: userRef, phase: { select: { name: true } }, task: { select: { title: true } }, approvedBy: userRef },
  });
  const timesheets = recentEntries.map((e) => ({
    id: e.id, date: isoOf(e.date), userId: e.userId, userName: e.user.name, phase: e.phase?.name ?? null, task: e.task?.title ?? null,
    hours: round2(Number(e.hours)), billable: e.billable, notes: e.notes, status: e.status, rejectReason: e.rejectReason,
    approvedBy: e.approvedBy?.name ?? null, cost: showRates && e.costRate !== null ? round2(Number(e.hours) * Number(e.costRate)) : null,
  }));

  // Revenue side: invoices raised on the project's sales order or its jobcards.
  const invoiceWhere: Prisma.SalesInvoiceWhereInput[] = [];
  if (p.salesOrderId) invoiceWhere.push({ salesOrderId: p.salesOrderId });
  if (jcMap.size) invoiceWhere.push({ jobcardId: { in: [...jcMap.keys()] } });
  const invoices = invoiceWhere.length
    ? await db.salesInvoice.findMany({
      where: { OR: invoiceWhere, status: { notIn: ["DRAFT", "CANCELLED"] } },
      select: { id: true, number: true, date: true, status: true, subtotal: true, discount: true, total: true },
      orderBy: { date: "asc" },
    })
    : [];
  const invoicedTaxable = round2(invoices.reduce((s, i) => s + Number(i.subtotal) - Number(i.discount), 0));

  const contractValue = round2(Number(p.contractValue));
  const risk = riskReasons({ status: p.status, endDate: effectiveEndDate(p), totalBudget: budget.total, totalActual: actual.total }, today);
  const rows: BudgetRow[] = budgetRows(budget, actual);
  return {
    project: {
      id: p.id, code: p.code, name: p.name, status: p.status, priority: p.priority, location: p.location, description: p.description,
      partyId: p.partyId, partyName: p.party?.name ?? null, partyCode: p.party?.code ?? null,
      managerId: p.managerId, managerName: p.manager?.name ?? null, createdById: p.createdById,
      salesOrderId: p.salesOrderId, salesOrderNo: p.salesOrder?.number ?? null, salesOrderStatus: p.salesOrder?.status ?? null,
      salesOrderSubtotal: p.salesOrder ? round2(Number(p.salesOrder.subtotal)) : null,
      startDate: isoOf(p.startDate) || null, endDate: isoOf(p.endDate) || null, completedAt: p.completedAt ? p.completedAt.toISOString() : null,
      contractValue, budget, createdAt: p.createdAt.toISOString(),
      stage, stageLabel: PROJECT_STAGE_LABELS[stage],
      budgetMachine: round2(Number(p.budgetMachine)), budgetOverhead: round2(Number(p.budgetOverhead)),
      revisedEndDate: isoOf(p.revisedEndDate) || null,
      submittedAt: p.submittedAt ? p.submittedAt.toISOString() : null, submittedByName: p.submittedById ? people.get(p.submittedById) ?? null : null,
      approvedAt: p.approvedAt ? p.approvedAt.toISOString() : null, approvedByName: p.approvedById ? people.get(p.approvedById) ?? null : null,
      rejectedAt: p.rejectedAt ? p.rejectedAt.toISOString() : null, rejectReason: p.rejectReason,
      startedAt: p.startedAt ? p.startedAt.toISOString() : null,
      closedAt: p.closedAt ? p.closedAt.toISOString() : null, closedByName: p.closedById ? people.get(p.closedById) ?? null : null, closeReason: p.closeReason,
      baseline: p.baselineLockedAt
        ? { lockedAt: p.baselineLockedAt.toISOString(), startDate: isoOf(p.baselineStartDate) || null, endDate: isoOf(p.baselineEndDate) || null, budget: baselineBudget }
        : null,
    },
    access: {
      manage, editTasks, showRates, member, approve: canApproveProjectTime(user, ref), reopen: isPmAdmin(user) && p.status === "COMPLETED" && !p.closedAt,
      expenses: can(user.role, "expenses", "read"),
      /** Round 3: decide the approval (APPROVE_PROJECT grant; the submitter may not approve unless Admin). */
      approveProject: approver && !selfSubmitted, rejectProject: approver, selfSubmitted: approver && selfSubmitted,
      /** The cost sheet opens (assertCostingAccess): the module, and the project inside costingScope. */
      costing: can(user.role, "project-costing", "read") && (await db.project.count({ where: { AND: [{ id: p.id }, costingScope(user)] } })) > 0,
      approvalRequired: controls.requireProjectApproval,
    },
    /** Actions the viewer may run in the project's stage (closure checks are made when run). */
    actions,
    /** Closure checklist (running, on hold or completed projects that are not closed yet). */
    closure,
    /** Set when the checklist could not be worked out (complete / close still check on the server). */
    closureError,
    /** On hold before it started: the planning stage it was held in (stepper), else null. */
    heldFrom,
    progress: projectProgress(p.status, p.phases.map((ph) => ({ id: ph.id, status: ph.status, progressPct: ph.progressPct })), progressTasks),
    phases, unphased: { taskCount: unphased.total, doneCount: unphased.done, progress: unphased.pct },
    tasks, members, labour, timesheets, jobcards,
    material: costs.material, other: costs.other,
    actual, budgetRows: rows, risk, health: healthLabel(risk, p.status),
    invoices: invoices.map((i) => ({ id: i.id, number: i.number, date: isoOf(i.date), status: i.status, taxable: round2(Number(i.subtotal) - Number(i.discount)), total: round2(Number(i.total)) })),
    invoicedTaxable,
    margin: contractValue > 0 ? round2(contractValue - actual.total) : null,
    today,
  };
}
export type ProjectDetail = NonNullable<Awaited<ReturnType<typeof getProjectDetail>>>;

/** Projects the viewer can add tasks to, with their phases, team and tasks (task dialogs). */
export async function taskFormOptions(user: SessionUser, projectIds?: number[], db: DbClient = prisma) {
  const projects = await db.project.findMany({
    where: { status: { in: ["PLANNING", "ACTIVE", "ON_HOLD"] }, ...(projectIds ? { id: { in: projectIds } } : {}) },
    orderBy: { id: "desc" },
    select: {
      ...PROJECT_REF,
      phases: { orderBy: [{ sequence: "asc" }, { id: "asc" }], select: { id: true, name: true, status: true } },
      members: { select: { userId: true, user: { select: { id: true, name: true, role: true, isActive: true } } } },
      tasks: { orderBy: [{ sequence: "asc" }, { id: "asc" }], select: { id: true, title: true, status: true } },
    },
  });
  // Same rule as canEditTasks, checked against the members already loaded (no query per project).
  const pmWrite = can(user.role, "pm", "write");
  const out = [];
  for (const p of projects) {
    if (!canManageProject(user, p) && !(pmWrite && p.members.some((m) => m.userId === user.id))) continue;
    out.push({
      id: p.id, code: p.code, name: p.name,
      phases: p.phases.map((ph) => ({ id: ph.id, name: ph.name, completed: ph.status === "COMPLETED" })),
      assignees: p.members
        .filter((m) => m.user.isActive && (TASK_ASSIGNEE_ROLES as readonly string[]).includes(m.user.role))
        .map((m) => ({ id: m.user.id, name: m.user.name })),
      tasks: p.tasks.filter((t) => t.status !== "CANCELLED").map((t) => ({ id: t.id, title: t.title })),
    });
  }
  return out;
}
export type TaskFormProject = Awaited<ReturnType<typeof taskFormOptions>>[number];

export type TaskRow = {
  id: number; title: string; status: string; priority: string; projectId: number; projectCode: string; projectName: string; projectStatus: string;
  phaseId: number | null; phaseName: string | null; assigneeId: number | null; assigneeName: string | null;
  startDate: string | null; dueDate: string | null; plannedHours: number | null; loggedHours: number; overdue: boolean;
  dependsOnTitle: string | null; dependsOnStatus: string | null; description: string | null; dependsOnId: number | null;
  /** canUpdateStatus: move it (editors and the assignee); canCancel: cancel / restore it (editors only). */
  canUpdateStatus: boolean; canEdit: boolean; canCancel: boolean;
};

/** Tasks across projects (task list / board) with the viewer's rights on each. */
export async function listTaskRows(user: SessionUser, where: Prisma.ProjectTaskWhereInput = {}, db: DbClient = prisma): Promise<TaskRow[]> {
  const tasks = await db.projectTask.findMany({
    where,
    orderBy: [{ dueDate: "asc" }, { id: "asc" }],
    include: {
      project: { select: { ...PROJECT_REF, members: { select: { userId: true } } } },
      phase: { select: { name: true } },
      assignee: userRef,
      dependsOn: { select: { title: true, status: true } },
    },
    take: 2000,
  });
  const logged = new Map<number, number>();
  if (tasks.length) {
    const sums = await db.timesheet.groupBy({ by: ["taskId"], where: { taskId: { in: tasks.map((t) => t.id) }, status: { not: "REJECTED" } }, _sum: { hours: true } });
    for (const s of sums) if (s.taskId) logged.set(s.taskId, round2(Number(s._sum.hours ?? 0)));
  }
  const today = todayISO();
  const pmWrite = can(user.role, "pm", "write");
  return tasks.map((t) => {
    const open = isProjectOpen(t.project.status);
    const editor = open && (canManageProject(user, t.project) || (pmWrite && t.project.members.some((m) => m.userId === user.id)));
    return {
      id: t.id, title: t.title, status: t.status, priority: t.priority, projectId: t.projectId, projectCode: t.project.code,
      projectName: t.project.name, projectStatus: t.project.status, phaseId: t.phaseId, phaseName: t.phase?.name ?? null,
      assigneeId: t.assigneeId, assigneeName: t.assignee?.name ?? null, startDate: isoOf(t.startDate) || null, dueDate: isoOf(t.dueDate) || null,
      plannedHours: t.plannedHours === null ? null : Number(t.plannedHours), loggedHours: logged.get(t.id) ?? 0,
      overdue: isTaskOverdue(t, today), dependsOnTitle: t.dependsOn?.title ?? null, dependsOnStatus: t.dependsOn?.status ?? null,
      description: t.description, dependsOnId: t.dependsOnId,
      canUpdateStatus: open && (editor || t.assigneeId === user.id), canEdit: editor, canCancel: editor,
    };
  });
}

/* ───────── timesheet read models ───────── */

export type WeekEntry = {
  id: number; projectId: number; projectCode: string; projectName: string; projectStatus: string;
  phaseId: number | null; phaseName: string | null; taskId: number | null; taskTitle: string | null;
  date: string; hours: number; billable: boolean; notes: string | null; status: string; rejectReason: string | null;
  approvedBy: string | null;
};

/** One person's entries for one week (the timesheet grid). */
export async function loadWeek(user: SessionUser, weekStartRaw: string | null | undefined, requestedUserId?: number | null, db: DbClient = prisma) {
  const today = todayISO();
  const weekStart = weekStartRaw && isIsoDate(weekStartRaw) ? weekStartIso(weekStartRaw) : weekStartIso(today);
  const days = weekDaysIso(weekStart);
  const who = await targetUserFor(user, requestedUserId ?? null, db);
  const entries = await db.timesheet.findMany({
    where: { userId: who.id, date: { gte: dateOfIso(weekStart), lte: dateOfIso(days[6]) } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    include: {
      project: { select: { code: true, name: true, status: true } }, phase: { select: { name: true } }, task: { select: { title: true } },
      approvedBy: { select: { name: true } },
    },
  });
  const rows: WeekEntry[] = entries.map((e) => ({
    id: e.id, projectId: e.projectId, projectCode: e.project.code, projectName: e.project.name, projectStatus: e.project.status,
    phaseId: e.phaseId, phaseName: e.phase?.name ?? null, taskId: e.taskId, taskTitle: e.task?.title ?? null,
    date: isoOf(e.date), hours: round2(Number(e.hours)), billable: e.billable, notes: e.notes, status: e.status,
    rejectReason: e.rejectReason, approvedBy: e.approvedBy?.name ?? null,
  }));
  const byDay = days.map((dIso) => round2(rows.filter((r) => r.date === dIso).reduce((s, r) => s + r.hours, 0)));
  // Rows of the previous week (to copy the structure of a regular week).
  const prevStart = addDaysIso(weekStart, -7);
  const prev = await db.timesheet.findMany({
    where: { userId: who.id, date: { gte: dateOfIso(prevStart), lte: dateOfIso(addDaysIso(prevStart, 6)) } },
    select: { projectId: true, phaseId: true, taskId: true, billable: true, notes: true },
    orderBy: { id: "asc" },
  });
  const seen = new Set<string>();
  const previousRows = prev.filter((r) => {
    const k = rowKey(r.projectId, r.phaseId, r.taskId, r.billable);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).map((r) => ({ projectId: r.projectId, phaseId: r.phaseId, taskId: r.taskId, billable: r.billable, notes: r.notes }));
  return {
    weekStart, days, today, user: who, entries: rows, byDay,
    total: round2(byDay.reduce((s, h) => s + h, 0)),
    billable: round2(rows.filter((r) => r.billable).reduce((s, r) => s + r.hours, 0)),
    counts: Object.fromEntries(["DRAFT", "SUBMITTED", "APPROVED", "REJECTED"].map((s) => [s, rows.filter((r) => r.status === s).length])) as Record<string, number>,
    previousRows,
  };
}
export type WeekData = Awaited<ReturnType<typeof loadWeek>>;

/** Open projects the person is on the team of, with phases and tasks (grid pickers). */
export async function timesheetOptions(user: SessionUser, requestedUserId?: number | null, db: DbClient = prisma) {
  const who = await targetUserFor(user, requestedUserId ?? null, db);
  const projects = await db.project.findMany({
    where: { status: { in: ["PLANNING", "ACTIVE", "ON_HOLD"] }, members: { some: { userId: who.id } } },
    orderBy: { id: "desc" },
    select: {
      id: true, code: true, name: true, status: true,
      phases: { orderBy: [{ sequence: "asc" }, { id: "asc" }], select: { id: true, name: true, status: true } },
      tasks: { where: { status: { not: "CANCELLED" } }, orderBy: [{ sequence: "asc" }, { id: "asc" }], select: { id: true, title: true, phaseId: true, status: true, assigneeId: true } },
    },
  });
  return projects.map((p) => ({
    id: p.id, code: p.code, name: p.name, status: p.status,
    phases: p.phases.map((ph) => ({ id: ph.id, name: ph.name, completed: ph.status === "COMPLETED" })),
    tasks: p.tasks.map((t) => ({ id: t.id, title: t.title, phaseId: t.phaseId, done: t.status === "DONE", mine: t.assigneeId === who.id })),
  }));
}
export type TimesheetProjectOption = Awaited<ReturnType<typeof timesheetOptions>>[number];

/** Submitted hours the viewer may decide on, grouped by person · week · project. */
export async function approvalQueue(user: SessionUser, db: DbClient = prisma) {
  const where: Prisma.TimesheetWhereInput = {
    status: "SUBMITTED",
    ...(isPmAdmin(user) ? {} : { project: { managerId: user.id } }),
    ...(user.role === "ADMIN" ? {} : { userId: { not: user.id } }),
  };
  const entries = await db.timesheet.findMany({
    where,
    orderBy: [{ date: "asc" }, { id: "asc" }],
    include: {
      user: userRef, project: { select: { id: true, code: true, name: true, managerId: true, createdById: true } },
      phase: { select: { name: true } }, task: { select: { title: true } },
    },
    take: 2000,
  });
  type Group = {
    key: string; userId: number; userName: string; weekStart: string; projectId: number; projectCode: string; projectName: string;
    hours: number; billableHours: number; cost: number | null; submittedAt: string | null;
    entries: { id: number; date: string; phase: string | null; task: string | null; hours: number; billable: boolean; notes: string | null }[];
  };
  // Cost as approval will book it: the entry's rate, or the member's current rate when none was set.
  const memberRates = new Map<string, number>();
  if (entries.some((e) => !isRateSet(e.costRate === null ? null : Number(e.costRate)))) {
    const rows = await db.projectMember.findMany({
      where: { projectId: { in: [...new Set(entries.map((e) => e.projectId))] } },
      select: { projectId: true, userId: true, costRatePerHour: true },
    });
    for (const m of rows) memberRates.set(`${m.projectId}|${m.userId}`, round2(Number(m.costRatePerHour)));
  }
  const groups = new Map<string, Group>();
  for (const e of entries) {
    const weekStart = weekStartIso(isoOf(e.date));
    const key = `${e.userId}|${weekStart}|${e.projectId}`;
    const showCost = canApproveProjectTime(user, e.project);
    const g = groups.get(key) ?? {
      key, userId: e.userId, userName: e.user.name, weekStart, projectId: e.projectId, projectCode: e.project.code, projectName: e.project.name,
      hours: 0, billableHours: 0, cost: showCost ? 0 : null, submittedAt: e.submittedAt ? e.submittedAt.toISOString() : null, entries: [],
    };
    const hours = round2(Number(e.hours));
    g.hours = round2(g.hours + hours);
    if (e.billable) g.billableHours = round2(g.billableHours + hours);
    if (g.cost !== null) {
      const booked = e.costRate === null ? null : Number(e.costRate);
      const rate = isRateSet(booked) ? booked : memberRates.get(`${e.projectId}|${e.userId}`) ?? 0;
      g.cost = round2(g.cost + hours * rate);
    }
    g.entries.push({ id: e.id, date: isoOf(e.date), phase: e.phase?.name ?? null, task: e.task?.title ?? null, hours, billable: e.billable, notes: e.notes });
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.weekStart.localeCompare(b.weekStart) || a.userName.localeCompare(b.userName));
}
export type ApprovalGroup = Awaited<ReturnType<typeof approvalQueue>>[number];

/** People an Admin / Manager may keep a timesheet for (internal, active). */
export async function timesheetUsers(user: SessionUser, db: DbClient = prisma): Promise<{ id: number; name: string }[] | null> {
  if (!isPmAdmin(user)) return null;
  const users = await db.user.findMany({ where: { isActive: true, role: { not: "VENDOR" } }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  return users;
}

/** Can the viewer approve anyone's hours at all (shows the Approvals tab)? */
export async function isApprover(user: SessionUser, db: DbClient = prisma): Promise<boolean> {
  if (isPmAdmin(user)) return true;
  return (await db.project.count({ where: { managerId: user.id } })) > 0;
}

/* ───────── dashboard ───────── */

export async function pmDashboard(user: SessionUser, db: DbClient = prisma) {
  const today = todayISO();
  const weekStart = weekStartIso(today);
  const weekEnd = addDaysIso(weekStart, 6);
  const [rows, openTasks, weekEntries, approvals] = await Promise.all([
    listProjectRows(user, {}, db),
    listTaskRows(user, { status: { in: OPEN_TASK_STATUSES }, project: { status: { in: ["PLANNING", "ACTIVE", "ON_HOLD"] } } }, db),
    db.timesheet.findMany({
      where: { date: { gte: dateOfIso(weekStart), lte: dateOfIso(weekEnd) }, status: { not: "REJECTED" } },
      select: { userId: true, hours: true, status: true, billable: true },
    }),
    isApprover(user, db).then(async (yes) => (yes ? (await approvalQueue(user, db)) : [])),
  ]);
  const active = rows.filter((r) => r.status === "ACTIVE");
  const openRows = rows.filter((r) => isProjectOpen(r.status));
  const atRisk = openRows.filter((r) => r.risk.length > 0);
  const overdue = openTasks.filter((t) => t.overdue);
  const mine = openTasks.filter((t) => t.assigneeId === user.id);
  const teamHours = round2(weekEntries.reduce((s, e) => s + Number(e.hours), 0));
  const myHours = round2(weekEntries.filter((e) => e.userId === user.id).reduce((s, e) => s + Number(e.hours), 0));
  const budgetTotal = round2(openRows.reduce((s, r) => s + r.budget.total, 0));
  const actualTotal = round2(openRows.reduce((s, r) => s + r.actual.total, 0));
  return {
    today, weekStart,
    counts: {
      active: active.length,
      planning: rows.filter((r) => r.status === "PLANNING").length,
      awaitingApproval: rows.filter((r) => r.stage === "PENDING_APPROVAL").length,
      onHold: rows.filter((r) => r.status === "ON_HOLD").length,
      completed: rows.filter((r) => r.status === "COMPLETED").length,
      atRisk: atRisk.length,
      overdueTasks: overdue.length,
      openTasks: openTasks.length,
      myOpenTasks: mine.length,
      pendingApprovals: approvals.reduce((s, g) => s + g.entries.length, 0),
      pendingApprovalHours: round2(approvals.reduce((s, g) => s + g.hours, 0)),
    },
    hours: { team: teamHours, mine: myHours, billable: round2(weekEntries.filter((e) => e.billable).reduce((s, e) => s + Number(e.hours), 0)) },
    money: { budgetTotal, actualTotal, usedPct: budgetTotal > 0 ? Math.round((actualTotal / budgetTotal) * 100) : null },
    budgetBars: openRows
      .filter((r) => r.budget.total > 0 || r.actual.total > 0)
      .sort((a, b) => (b.usedPct ?? 0) - (a.usedPct ?? 0))
      .slice(0, 10)
      .map((r) => ({ id: r.id, code: r.code, name: r.name, budget: r.budget.total, actual: r.actual.total, usedPct: r.usedPct })),
    atRisk: atRisk.slice(0, 8).map((r) => ({ id: r.id, code: r.code, name: r.name, reasons: r.risk, managerName: r.managerName, progress: r.progress })),
    overdue: overdue.slice(0, 8),
    mine: mine.slice(0, 8),
    approvals: approvals.slice(0, 6),
    recent: rows.slice(0, 6),
  };
}

/* ───────── form options ───────── */

export type ProjectFormOptions = Awaited<ReturnType<typeof projectFormOptions>>;

/** Customers, open sales orders and eligible project managers for the project form. */
export async function projectFormOptions(db: DbClient = prisma) {
  const [customers, salesOrders, managers, controls] = await Promise.all([
    db.party.findMany({
      where: { type: { in: ["CUSTOMER", "BOTH"] }, isActive: true },
      select: { id: true, code: true, name: true, city: true },
      orderBy: { name: "asc" },
    }),
    db.salesOrder.findMany({
      where: { status: { not: "CANCELLED" } },
      select: {
        id: true, number: true, date: true, partyId: true, status: true, subtotal: true, deliveryDate: true, party: { select: { name: true } },
        projects: { where: { status: { not: "CANCELLED" } }, select: { id: true, code: true } },
      },
      orderBy: { id: "desc" },
      take: 500,
    }),
    db.user.findMany({
      where: { isActive: true, role: { in: [...MANAGER_ROLES] } },
      select: { id: true, name: true, role: true },
      orderBy: { name: "asc" },
    }),
    getControls(db),
  ]);
  return {
    customers: customers.map((c) => ({ id: c.id, code: c.code, name: c.name, city: c.city })),
    salesOrders: salesOrders.map((so) => ({
      id: so.id, number: so.number, date: isoOf(so.date), partyId: so.partyId, partyName: so.party.name, status: so.status,
      subtotal: round2(Number(so.subtotal)), projects: so.projects.map((p) => p.code), projectIds: so.projects.map((p) => p.id),
      deliveryDate: so.deliveryDate ? todayISO(so.deliveryDate) : null,
    })),
    managers: managers.map((m) => ({ id: m.id, name: m.name, role: m.role })),
    /** Round 3: order statuses a project may be raised on (null = any but cancelled; set while project approval is required). */
    soStatuses: controls.requireProjectApproval ? [...PROJECT_SO_STATUSES] as string[] : null,
  };
}

/** The stored values of a project for its edit form. */
export async function projectForEdit(id: number, db: DbClient = prisma) {
  const p = await db.project.findUnique({ where: { id } });
  if (!p) return null;
  return {
    id: p.id, code: p.code, name: p.name, status: p.status, managerId: p.managerId, createdById: p.createdById,
    partyId: p.partyId, salesOrderId: p.salesOrderId, location: p.location ?? "", startDate: isoOf(p.startDate), endDate: isoOf(p.endDate),
    priority: p.priority, contractValue: round2(Number(p.contractValue)), budgetMaterial: round2(Number(p.budgetMaterial)),
    budgetLabour: round2(Number(p.budgetLabour)), budgetOther: round2(Number(p.budgetOther)), description: p.description ?? "",
    budgetMachine: round2(Number(p.budgetMachine)), budgetOverhead: round2(Number(p.budgetOverhead)),
    revisedEndDate: isoOf(p.revisedEndDate),
    baselineLockedAt: p.baselineLockedAt ? p.baselineLockedAt.toISOString() : null,
    baselineEndDate: isoOf(p.baselineEndDate),
    closedAt: p.closedAt ? p.closedAt.toISOString() : null,
    // updateProject refuses plan changes while the project waits for approval.
    pendingApproval: projectStage(p) === "PENDING_APPROVAL",
  };
}
export type ProjectEditValues = NonNullable<Awaited<ReturnType<typeof projectForEdit>>>;

/** Active internal users who are not on the team yet (add-member picker). */
export async function memberCandidates(projectId: number, db: DbClient = prisma) {
  const users = await db.user.findMany({
    where: { isActive: true, role: { not: "VENDOR" }, projectMemberships: { none: { projectId } } },
    select: { id: true, name: true, role: true, department: { select: { name: true } } },
    orderBy: { name: "asc" },
  });
  return users.map((x) => ({ id: x.id, name: x.name, role: x.role, department: x.department?.name ?? null }));
}

/* ───────── small list endpoints ───────── */

export async function listPhases(projectId: number, user: SessionUser) {
  const detail = await getProjectDetail(projectId, user);
  if (!detail) fail("Project not found", 404);
  return detail.phases;
}

export async function listMembers(projectId: number, user: SessionUser) {
  const detail = await getProjectDetail(projectId, user);
  if (!detail) fail("Project not found", 404);
  return detail.members;
}

/** Task status counts for a project list filter (board headers). */
export function statusCounts(tasks: { status: string }[]): Record<TaskStatusKey, number> {
  const out = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatusKey, number>;
  for (const t of tasks) if ((TASK_STATUSES as readonly string[]).includes(t.status)) out[t.status as TaskStatusKey] += 1;
  return out;
}

export { canMoveTask };
