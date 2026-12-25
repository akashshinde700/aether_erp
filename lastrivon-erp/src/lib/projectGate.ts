/**
 * Round-3 project gate: read helpers every module uses before booking work against a project, plus
 * the one shared PLANNING → ACTIVE transition.
 *
 * - The approval lifecycle adds no ProjectStatus values: `projectStage()` derives
 *   DRAFT / PENDING_APPROVAL / APPROVED / REJECTED from submittedAt, approvedAt and rejectedAt while
 *   the status is PLANNING, and CLOSED from closedAt.
 * - `startProjectTx()` is the data-level form of pm "start" (C1 makes pm projectAction("start") call
 *   it; B7 calls it with `system: true` on a project jobcard's first operation start).
 *
 * Server-only (reads the database). Client components import `projectStage()` and the labels from
 * the client-safe ./projectStageMeta.
 */
import type { SessionUser } from "./auth";
import { prisma, type DbClient } from "./db";
import { audit, HttpError } from "./api";
import { can } from "./permissions";
import { todayISO } from "./format";
import { dateOfIso, PROJECT_STATUS_LABEL, type ProjectStatusKey } from "./pm";
import { getControls } from "./controls";

// The stage list, labels and `projectStage()` live in the client-safe ./projectStageMeta; re-exported
// so server code has one import.
export { PROJECT_STAGES, PROJECT_STAGE_LABELS, projectStage } from "./projectStageMeta";
export type { ProjectStage, ProjectStageInput } from "./projectStageMeta";

const GATE_SELECT = {
  id: true,
  code: true,
  name: true,
  status: true,
  partyId: true,
  salesOrderId: true,
  managerId: true,
  createdById: true,
  startDate: true,
  submittedAt: true,
  approvedAt: true,
  rejectedAt: true,
  closedAt: true,
} as const;

export type GateProject = {
  id: number;
  code: string;
  name: string;
  status: ProjectStatusKey;
  partyId: number | null;
  salesOrderId: number | null;
  managerId: number | null;
  createdById: number | null;
  startDate: Date | null;
  submittedAt: Date | null;
  approvedAt: Date | null;
  rejectedAt: Date | null;
  closedAt: Date | null;
};

/** Why a project cannot take new work, or null when it can (approval aside). */
function blockedState(p: Pick<GateProject, "status" | "closedAt">): string | null {
  if (p.status === "CANCELLED") return "cancelled";
  if (p.closedAt) return "closed";
  if (p.status === "COMPLETED") return "completed";
  if (p.status === "ON_HOLD") return "on hold";
  return null;
}

/**
 * Guard for booking work against a project (PO, GRN, BOM, work order, issue, transfer, …):
 * - no id → no-op (returns null);
 * - 404 "Project not found";
 * - 409 "Project PRJ-.. is cancelled|closed|completed|on hold — can't <what>";
 * - when Company.requireProjectApproval is on: 409 "Project PRJ-.. is not approved yet" unless it
 *   was approved or is already ACTIVE (legacy running projects).
 * Returns the project row it checked.
 */
export async function assertProjectExecutable(
  projectId: number | null | undefined,
  db: DbClient = prisma,
  what = "book work against it",
): Promise<GateProject | null> {
  if (projectId === null || projectId === undefined) return null;
  const p = (await db.project.findUnique({ where: { id: projectId }, select: GATE_SELECT })) as GateProject | null;
  if (!p) throw new HttpError("Project not found", 404);
  const state = blockedState(p);
  if (state) throw new HttpError(`Project ${p.code} is ${state} — can't ${what}`, 409);
  if (!p.approvedAt && p.status !== "ACTIVE") {
    const controls = await getControls(db);
    if (controls.requireProjectApproval) throw new HttpError(`Project ${p.code} is not approved yet`, 409);
  }
  return p;
}

/** The non-cancelled project of a sales order (oldest first), or null. */
export async function projectForSalesOrder(soId: number, db: DbClient = prisma): Promise<GateProject | null> {
  return (await db.project.findFirst({
    where: { salesOrderId: soId, status: { not: "CANCELLED" } },
    orderBy: { id: "asc" },
    select: GATE_SELECT,
  })) as GateProject | null;
}

type StartUser = Pick<SessionUser, "id" | "email" | "role"> & { name?: string };

export type StartProjectResult = {
  started: boolean;
  /** Why nothing happened (system mode only; user mode throws instead). */
  reason?: string;
  project: GateProject | null;
};

/** Mirror of pm.ts canManageProject (kept here so lib code never imports server/api/pm.ts). */
function canManage(user: StartUser, p: Pick<GateProject, "managerId" | "createdById">): boolean {
  if (user.role === "ADMIN" || user.role === "MANAGER") return true;
  return can(user.role, "pm", "write") && (p.managerId === user.id || p.createdById === user.id);
}

/**
 * Start a PLANNING project (→ ACTIVE) inside the caller's transaction: claims
 * `updateMany {id, status: "PLANNING"}`, defaults startDate to today (IST), stamps startedAt and
 * audits "START" (details `{from, to, system}`).
 *
 * - User mode (default): the pm "start" rules — 404 "Project not found"; 403 unless the user can
 *   manage the project (Admin / Manager, or a pm writer who manages or created it); 409 when it is not
 *   PLANNING; 409 "Project PRJ-.. is not approved yet" when requireProjectApproval is on and it is not
 *   approved; 409 when a concurrent change wins the claim.
 * - `system: true` (first operation of a project jobcard): no manager check and never throws for
 *   project state — returns `{started: false, reason}` when the project is missing, not PLANNING, or
 *   not approved while approval is required.
 */
export async function startProjectTx(
  tx: DbClient,
  projectId: number,
  user: StartUser,
  opts: { system?: boolean } = {},
): Promise<StartProjectResult> {
  const system = opts.system === true;
  const p = (await tx.project.findUnique({ where: { id: projectId }, select: GATE_SELECT })) as GateProject | null;
  if (!p) {
    if (system) return { started: false, reason: "Project not found", project: null };
    throw new HttpError("Project not found", 404);
  }
  if (!system && !canManage(user, p)) {
    throw new HttpError("Only the project manager, the person who created the project, or an Admin / Manager can change this project", 403);
  }
  if (p.status !== "PLANNING") {
    const label = (PROJECT_STATUS_LABEL[p.status] ?? p.status).toLowerCase();
    if (system) return { started: false, reason: `${p.code} is ${label}`, project: p };
    throw new HttpError(`${p.code} is ${label} — it can't be started`, 409);
  }
  if (!p.approvedAt) {
    const controls = await getControls(tx);
    if (controls.requireProjectApproval) {
      if (system) return { started: false, reason: `Project ${p.code} is not approved yet`, project: p };
      throw new HttpError(`Project ${p.code} is not approved yet`, 409);
    }
  }
  const now = new Date();
  const startDate = p.startDate ?? dateOfIso(todayISO(now));
  const claim = await tx.project.updateMany({
    where: { id: p.id, status: "PLANNING" },
    data: { status: "ACTIVE", startedAt: now, ...(p.startDate ? {} : { startDate }) },
  });
  if (claim.count !== 1) {
    if (system) return { started: false, reason: "The project changed while it was being started", project: p };
    throw new HttpError("The project changed while you were working on it — refresh and try again", 409);
  }
  await audit(user.email, "START", "Project", p.id, tx, {
    userId: user.id,
    details: { from: "PLANNING", to: "ACTIVE", startDate: todayISO(startDate), ...(system ? { system: true } : {}) },
  });
  return { started: true, project: { ...p, status: "ACTIVE", startDate } };
}
