import type { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import type { ApiExtension } from "./types";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, errorResponse, ok, optionalStr, posInt } from "@/lib/api";
import { notifyUsers } from "@/lib/notify";
import { jobcardAccessError } from "@/lib/scoping";
import { pageChip, pagesFromJson } from "@/components/pdf/pageRanges";
import { stageLabel } from "@/lib/processStages";
import { addAssignmentNote } from "@/server/api/assignments";
import { drawingAssignContext } from "@/server/api/attachments";
import { createOperationFromProcess } from "@/server/api/operationTasks";
import { createProcess, getProcess, listProcesses, updateProcess } from "@/server/api/processes";
import { workOrderReadinessItems } from "@/server/api/workOrders";

// ─────────────────────────── Completion readiness ───────────────────────────

export type ReadinessItem = {
  key: "status" | "released" | "quantity" | "material" | "operations" | "tasks" | "vendor" | "assignments" | "quality" | "checklist" | "drawings";
  label: string;
  ok: boolean;
  /** Blocking items stop Complete; advisory items are shown as hints only. */
  blocking: boolean;
  detail: string;
  /** HTTP status the Complete action answers with when this is the first blocker. */
  status: number;
};

export type JobcardReadiness = { ready: boolean; blockers: number; items: ReadinessItem[] };

const OPEN_TASK: Prisma.EnumOperationTaskStatusFilter = { notIn: ["COMPLETED", "CANCELLED"] };

function qty(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}

/**
 * Everything that must be true before a jobcard can be completed, in the order the
 * Complete action checks it (the first failing blocker becomes its error). Safe to
 * call inside a transaction.
 */
export async function jobcardReadiness(db: DbClient, jobcardId: number): Promise<JobcardReadiness> {
  const jc = await db.jobcard.findUnique({
    where: { id: jobcardId },
    include: { item: { select: { code: true, qcRequired: true } } },
  });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  const items: ReadinessItem[] = [];

  const closed = jc.status === "CANCELLED" || jc.status === "COMPLETED";
  items.push({
    key: "status", label: "Jobcard is open", blocking: true, ok: !closed, status: 409,
    detail: closed ? `Jobcard is already ${jc.status}` : `Status: ${jc.status.replace(/_/g, " ").toLowerCase()}`,
  });
  // Round 3 · B6: "Work order released" (blocking, flag-gated) and "Material requirement issued" (advisory).
  const workOrder = await workOrderReadinessItems(db, jc);
  if (workOrder.released) items.push(workOrder.released);

  const ordered = Number(jc.qtyOrdered);
  const produced = Number(jc.qtyProduced);
  const pending = Math.max(0, ordered - produced);
  const qtyOk = produced >= ordered - 0.001;
  items.push({
    key: "quantity", label: "Good quantity produced", blocking: true, ok: qtyOk, status: 409,
    detail: qtyOk
      ? `${qty(produced)} of ${qty(ordered)} good pieces produced`
      : `Good quantity pending: ${pending}. Complete actual production before closing this jobcard; party mapping cannot close it.`,
  });

  const [operationTotal, openOperations] = await Promise.all([
    db.jobcardOperation.count({ where: { jobcardId } }),
    db.jobcardOperation.findMany({
      where: { jobcardId, status: { notIn: ["COMPLETED", "SKIPPED"] } },
      orderBy: { sequence: "asc" },
      select: { processName: true },
    }),
  ]);
  items.push({
    key: "operations", label: "Operations done", blocking: true, ok: !openOperations.length, status: 409,
    detail: openOperations.length
      ? `Operations still open: ${openOperations.map((op) => op.processName).join(", ")}. Complete and approve every operator task first.`
      : operationTotal ? `All ${operationTotal} operation(s) completed or skipped` : "No operations on this jobcard",
  });

  const openTasks = await db.jobcardOperationAssignee.count({ where: { operation: { jobcardId }, status: OPEN_TASK } });
  items.push({
    key: "tasks", label: "Operator tasks approved", blocking: true, ok: !openTasks, status: 409,
    detail: openTasks ? `${openTasks} operator task(s) are still awaiting submission or approval` : "No open operator tasks",
  });

  const openVendor = await db.vendorWorkOrder.count({ where: { jobcardId, status: { notIn: ["COMPLETED", "CANCELLED"] } } });
  items.push({
    key: "vendor", label: "Vendor work orders closed", blocking: true, ok: !openVendor, status: 409,
    detail: openVendor
      ? `${openVendor} linked vendor work order(s) are still open. Complete their delivery, GRN and rejection disposition first.`
      : "No open vendor work orders",
  });

  const openAssignments = await db.assignment.findMany({
    where: { attachment: { refType: "JOBCARD", refId: jobcardId }, status: { notIn: ["COMPLETED", "CANCELLED"] } },
    select: { department: { select: { name: true } } },
  });
  const byDept: Record<string, number> = {};
  for (const row of openAssignments) {
    const name = row.department?.name || "Unassigned department";
    byDept[name] = (byDept[name] || 0) + 1;
  }
  const deptDetail = Object.entries(byDept).map(([name, count]) => `${name} (${count})`).join(", ");
  items.push({
    key: "assignments", label: "Drawing assignments approved", blocking: true, ok: !openAssignments.length, status: 400,
    detail: openAssignments.length
      ? `${openAssignments.length} assignment(s) are still open — ${deptDetail}. Every department must finish its pages before the project can be completed.`
      : "Every drawing assignment is approved or cancelled",
  });

  // Quality: no pending QC, and when any QC was decided (or the item demands QC)
  // the latest decided one must be PASS. A FAIL stays on record; a later passing
  // re-inspection clears it.
  const qcs = await db.qualityCheck.findMany({
    where: { jobcardId },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: { number: true, result: true },
  });
  const pendingQc = qcs.filter((qc) => qc.result === "PENDING");
  const decided = qcs.filter((qc) => qc.result !== "PENDING");
  const latest = decided[decided.length - 1];
  const needsQc = decided.length > 0 || Boolean(jc.item?.qcRequired);
  let qcOk = true;
  let qcDetail = latest ? `Passed (${latest.number})` : "No quality check required for this jobcard";
  if (pendingQc.length) {
    qcOk = false;
    qcDetail = `Quality check ${pendingQc.map((qc) => qc.number).join(", ")} is still pending — record PASS or FAIL first.`;
  } else if (needsQc && !latest) {
    qcOk = false;
    qcDetail = `Item ${jc.item?.code ?? ""} needs a passing quality check before completion — record a QC for this jobcard.`.replace("  ", " ");
  } else if (latest && latest.result !== "PASS") {
    qcOk = false;
    qcDetail = `Latest quality check ${latest.number} failed — rework and record a passing re-inspection before completing.`;
  }
  items.push({ key: "quality", label: "Quality check passed", blocking: true, ok: qcOk, status: 409, detail: qcDetail });

  // Advisory hints (never block).
  let checklistDone = 0;
  let checklistTotal = 6;
  if (jc.checklist) {
    try {
      const parsed: unknown = JSON.parse(jc.checklist);
      if (Array.isArray(parsed) && parsed.length) {
        checklistTotal = parsed.length;
        checklistDone = parsed.filter((row) => typeof row === "object" && row && (row as { done?: unknown }).done === true).length;
      }
    } catch {
      /* default checklist */
    }
  }
  items.push({
    key: "checklist", label: "Checklist ticked", blocking: false, ok: checklistDone === checklistTotal, status: 200,
    detail: `${checklistDone} of ${checklistTotal} checklist items ticked`,
  });
  const drawings = await db.attachment.count({ where: { refType: "JOBCARD", refId: jobcardId, category: { in: ["ASSEMBLY", "SUBASSEMBLY", "SUBPART"] } } });
  items.push({
    key: "drawings", label: "Drawings on file", blocking: false, ok: drawings > 0, status: 200,
    detail: drawings ? `${drawings} drawing PDF(s) uploaded` : "No assembly / sub-assembly / sub-part drawing uploaded",
  });
  if (workOrder.material) items.push(workOrder.material);

  const blockers = items.filter((item) => item.blocking && !item.ok).length;
  return { ready: blockers === 0, blockers, items };
}

/** Throw the first blocking readiness failure (used by the Complete action). */
export async function assertJobcardReady(db: DbClient, jobcardId: number): Promise<void> {
  const readiness = await jobcardReadiness(db, jobcardId);
  const blocker = readiness.items.find((item) => item.blocking && !item.ok);
  if (blocker) throw new HttpError(blocker.detail, blocker.status);
}

/** Everyone who should hear that a jobcard was completed or reverted (minus the actor). */
export async function jobcardStakeholderIds(db: DbClient, jobcardId: number, actorId: number, includeManagers: boolean): Promise<number[]> {
  const jc = await db.jobcard.findUnique({ where: { id: jobcardId }, select: { projectEngineerId: true, assignedOperatorId: true } });
  const departments = await db.assignment.findMany({
    where: { attachment: { refType: "JOBCARD", refId: jobcardId }, status: { not: "CANCELLED" }, departmentId: { not: null } },
    select: { department: { select: { headUserId: true } } },
  });
  const operationDepartments = await db.jobcardOperation.findMany({
    where: { jobcardId, departmentId: { not: null } },
    select: { department: { select: { headUserId: true } } },
  });
  const managers = includeManagers
    ? await db.user.findMany({ where: { isActive: true, role: { in: ["ADMIN", "MANAGER"] } }, select: { id: true } })
    : [];
  const ids = [
    jc?.projectEngineerId,
    jc?.assignedOperatorId,
    ...departments.map((row) => row.department?.headUserId),
    ...operationDepartments.map((row) => row.department?.headUserId),
    ...managers.map((row) => row.id),
  ].filter((id): id is number => typeof id === "number" && id !== actorId);
  return [...new Set(ids)];
}

// ─────────────────────────────── Revert ───────────────────────────────

/**
 * COMPLETED → IN_PROGRESS (or ON_HOLD) with a mandatory reason, recorded as a
 * JobcardNote of kind REVERT. Optionally sends approved department work back
 * for rework (root drawing assignments of the chosen departments).
 */
export async function revertJobcard(user: SessionUser, id: number, body: Record<string, unknown>): Promise<Response> {
  if (!isManager(user)) return bad("Only Admin or Manager can revert a completed jobcard", 403);
  const reason = optionalStr(body.reason);
  if (!reason || reason.length < 5) return bad("Explain why the jobcard is being reverted (at least 5 characters)", 422);
  if (reason.length > 1000) return bad("The revert reason is limited to 1,000 characters", 422);
  const target = body.targetStatus === "ON_HOLD" ? "ON_HOLD" : "IN_PROGRESS";
  if (body.targetStatus !== undefined && body.targetStatus !== null && body.targetStatus !== "" && !["IN_PROGRESS", "ON_HOLD"].includes(String(body.targetStatus))) {
    return bad("A completed jobcard can only be reverted to In Progress or On Hold", 422);
  }
  const rawDepartments = Array.isArray(body.reopenDepartmentIds) ? body.reopenDepartmentIds : [];
  const reopenDepartmentIds = [...new Set(rawDepartments.map(posInt).filter((value): value is number => Boolean(value)))];
  if (reopenDepartmentIds.length !== rawDepartments.length) return bad("Choose valid departments to send back for rework", 422);

  const result = await prisma.$transaction(async (tx) => {
    const jc = await tx.jobcard.findUnique({ where: { id } });
    if (!jc) throw new HttpError("Jobcard not found", 404);
    if (jc.status !== "COMPLETED") throw new HttpError(`Only a completed jobcard can be reverted (current: ${jc.status})`, 409);
    const claim = await tx.jobcard.updateMany({
      where: { id, status: "COMPLETED" },
      data: { status: target, workStatus: "IN_PROGRESS", completedAt: null, completedById: null },
    });
    if (claim.count !== 1) throw new HttpError("Jobcard status changed concurrently; refresh and try again", 409);

    const reopened: { id: number; assignedToId: number }[] = [];
    if (reopenDepartmentIds.length) {
      const roots = await tx.assignment.findMany({
        where: {
          attachment: { refType: "JOBCARD", refId: id },
          departmentId: { in: reopenDepartmentIds },
          parentAssignmentId: null,
          status: { in: ["SUBMITTED", "COMPLETED"] },
        },
        select: { id: true, status: true, assignedToId: true },
      });
      for (const row of roots) {
        await tx.assignment.update({
          where: { id: row.id },
          data: {
            status: "REOPENED", submittedAt: null, completedAt: null, reviewedById: user.id, reviewedAt: new Date(),
            reworkReason: `Jobcard reverted: ${reason}`, revision: { increment: 1 },
          },
        });
        await tx.assignmentEvent.create({
          data: { assignmentId: row.id, actorId: user.id, action: "REWORK", fromStatus: row.status, toStatus: "REOPENED", remarks: `Jobcard reverted: ${reason}` },
        });
        reopened.push(row);
      }
    }
    await tx.jobcardNote.create({ data: { jobcardId: id, kind: "REVERT", body: reason, authorId: user.id } });
    await audit(user.email, "REVERT", "Jobcard", id, tx);
    return { number: jc.number, reopened };
  });

  const recipients = await jobcardStakeholderIds(prisma, id, user.id, false);
  await notifyUsers(recipients, {
    type: "APPROVAL",
    title: `Jobcard ${result.number} reverted to ${target === "ON_HOLD" ? "on hold" : "in progress"}`,
    body: reason,
    link: `/jobcards/${id}`,
  });
  if (result.reopened.length) {
    await notifyUsers(result.reopened.map((row) => row.assignedToId), {
      type: "APPROVAL",
      title: `Work on ${result.number} sent back for rework`,
      body: reason,
      link: "/my-work",
    });
  }
  return ok({ id, status: target, reopenedAssignments: result.reopened.map((row) => row.id) });
}

// ─────────────────────────────── Activity ───────────────────────────────

export type ActivityType = "audit" | "note" | "assignment" | "task";

export type ActivityItem = {
  id: string;
  type: ActivityType;
  at: string;
  actor: string;
  action: string;
  title: string;
  detail: string | null;
  status: string | null;
};

const AUDIT_TITLES: Record<string, string> = {
  CREATE: "Jobcard created",
  STATUS: "Status changed",
  COMPLETE: "Jobcard completed",
  REVERT: "Jobcard reverted",
  ASSIGN: "Operator / engineer assignment changed",
  PROGRESS: "Progress or checklist updated",
  NOTE: "Note added",
  UPLOAD: "Drawing uploaded",
  DELETE: "Drawing deleted",
  ADD_TASK: "Department task added",
  RELEASE: "Work order released",
  RELEASE_REFUSED: "Release refused — material short",
  UNRELEASE: "Work order unreleased",
  CANCEL: "Jobcard cancelled",
};

/** Timeline titles of JobcardNote kinds. */
const NOTE_TITLES: Record<string, string> = {
  REVERT: "Jobcard reverted",
  WORK_UPDATE: "Work update",
  BOM: "Planned from a BOM",
  RELEASE: "Work order released",
  UNRELEASE: "Work order unreleased",
  MATERIAL_SHORT: "Released with material short",
  CANCEL: "Jobcard cancelled",
};

/**
 * Newest-first timeline merging the jobcard's audit log, notes, drawing-assignment
 * events and operation-task events — scoped to what the viewer may see.
 */
export async function jobcardActivity(
  user: SessionUser,
  jobcardId: number,
  filter: ActivityType | "all" = "all",
  limit = 200,
): Promise<ActivityItem[]> {
  const jc = await prisma.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, projectEngineerId: true, assignedOperatorId: true } });
  if (!jc) return [];
  let departmentId: number | null = null;
  if (user.role === "DEPARTMENT_HEAD") {
    departmentId = user.departmentId
      ?? (await prisma.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId
      ?? -1;
  }
  const ownRowsOnly = (user.role === "OPERATOR" && jc.assignedOperatorId !== user.id)
    || (user.role === "PROJECT_ENGINEER" && jc.projectEngineerId !== user.id && jc.assignedOperatorId !== user.id);

  const assignmentWhere: Prisma.AssignmentWhereInput = {
    attachment: { refType: "JOBCARD", refId: jobcardId },
    ...(departmentId !== null ? { departmentId } : {}),
    ...(ownRowsOnly ? { OR: [{ assignedToId: user.id }, { assignedById: user.id }] } : {}),
  };
  const taskWhere: Prisma.JobcardOperationAssigneeWhereInput = {
    operation: { jobcardId, ...(departmentId !== null ? { departmentId } : {}) },
    ...(ownRowsOnly ? { userId: user.id } : {}),
  };
  const want = (type: ActivityType) => filter === "all" || filter === type;
  const items: ActivityItem[] = [];

  if (want("audit")) {
    const operations = await prisma.jobcardOperation.findMany({ where: { jobcardId }, select: { id: true, processName: true } });
    const logs = await prisma.auditLog.findMany({
      where: {
        OR: [
          { entity: "Jobcard", entityId: jobcardId },
          { entity: "Attachment:JOBCARD", entityId: jobcardId },
          ...(operations.length && departmentId === null && !ownRowsOnly
            ? [{ entity: "JobcardOperation", entityId: { in: operations.map((op) => op.id) } }]
            : []),
        ],
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    const names = new Map(
      (await prisma.user.findMany({
        where: { email: { in: [...new Set(logs.map((log) => log.userEmail).filter((email): email is string => Boolean(email)))] } },
        select: { email: true, name: true },
      }))
        .map((row) => [row.email, row.name]),
    );
    const opNames = new Map(operations.map((op) => [op.id, op.processName]));
    for (const log of logs) {
      // Notes are listed from JobcardNote itself.
      if (log.entity === "Jobcard" && log.action === "NOTE") continue;
      const isOperation = log.entity === "JobcardOperation";
      items.push({
        id: `audit-${log.id}`,
        type: "audit",
        at: log.createdAt.toISOString(),
        actor: (log.userEmail && names.get(log.userEmail)) || log.userEmail || "system",
        action: log.action,
        title: isOperation
          ? `Operation “${opNames.get(log.entityId ?? 0) ?? `#${log.entityId}`}” · ${log.action.replace(/_/g, " ").toLowerCase()}`
          : log.entity === "Attachment:JOBCARD"
            ? (log.action === "UPLOAD" ? "Drawing uploaded" : log.action === "DELETE" ? "Drawing deleted" : `Drawing ${log.action.toLowerCase()}`)
            : AUDIT_TITLES[log.action] ?? log.action.replace(/_/g, " ").toLowerCase(),
        detail: null,
        status: null,
      });
    }
  }

  if (want("note")) {
    const notes = await prisma.jobcardNote.findMany({
      where: { jobcardId },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { author: { select: { name: true } } },
    });
    for (const note of notes) {
      items.push({
        id: `note-${note.id}`,
        type: "note",
        at: note.createdAt.toISOString(),
        actor: note.author?.name ?? "system",
        action: note.kind,
        title: NOTE_TITLES[note.kind] ?? "Comment",
        detail: note.body,
        status: note.kind === "REVERT" ? "REOPENED" : note.kind === "CANCEL" ? "CANCELLED" : note.kind === "MATERIAL_SHORT" ? "MATERIAL_SHORT" : null,
      });
    }
  }

  if (want("assignment")) {
    const events = await prisma.assignmentEvent.findMany({
      where: { assignment: assignmentWhere },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: {
        actor: { select: { name: true } },
        assignment: {
          select: {
            id: true, pageNumbers: true,
            assignedTo: { select: { name: true } },
            department: { select: { name: true } },
            attachment: { select: { filename: true } },
          },
        },
      },
    });
    for (const event of events) {
      const a = event.assignment;
      const verb: Record<string, string> = {
        ASSIGN: "assigned", START: "started", SUBMIT: "submitted", APPROVE: "approved", REWORK: "sent back for rework",
        CANCEL: "cancelled", NOTE: "note", REOPEN: "reopened",
      };
      items.push({
        id: `assignment-${event.id}`,
        type: "assignment",
        at: event.createdAt.toISOString(),
        actor: event.actor.name,
        action: event.action,
        title: `${a.attachment.filename} (${pageChip(pagesFromJson(a.pageNumbers))}) → ${a.assignedTo.name}${a.department ? ` · ${a.department.name}` : ""} · ${verb[event.action] ?? event.action.toLowerCase()}`,
        detail: event.remarks,
        status: event.toStatus,
      });
    }
  }

  if (want("task")) {
    const events = await prisma.jobcardOperationTaskEvent.findMany({
      where: { task: taskWhere },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: {
        actor: { select: { name: true } },
        task: { select: { user: { select: { name: true } }, operation: { select: { processName: true, stage: true } } } },
      },
    });
    for (const event of events) {
      items.push({
        id: `task-${event.id}`,
        type: "task",
        at: event.createdAt.toISOString(),
        actor: event.actor.name,
        action: event.action,
        title: `${event.task.operation.processName}${event.task.operation.stage ? ` (${stageLabel(event.task.operation.stage)})` : ""} · ${event.task.user.name} · ${event.action.toLowerCase()}`,
        detail: event.remarks,
        status: event.toStatus,
      });
    }
  }

  return items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, limit);
}

// ─────────────────────────────── API routes ───────────────────────────────

async function readableJobcard(user: SessionUser, id: number | null): Promise<Response | null> {
  if (!id) return bad("Invalid jobcard id");
  const jc = await prisma.jobcard.findUnique({ where: { id }, select: { id: true, assignedOperatorId: true, projectEngineerId: true } });
  if (!jc) return bad("Jobcard not found", 404);
  return jobcardAccessError(user, jc);
}

const ACTIVITY_TYPES = new Set(["all", "audit", "note", "assignment", "task"]);

/**
 * POST /jobcards/:id/operations with the round-3 `inspectionRequired` flag (B6). The operation is
 * created by createOperationFromProcess (its own transaction and checks); a requested inspection is
 * then set on the new row only, and audited. Invalid values are refused before anything is created.
 */
async function addOperationWithInspection(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const raw = body.inspectionRequired;
  if (raw !== undefined && raw !== null && raw !== "" && ![true, false, "true", "false", "1", "0"].includes(raw as never)) {
    return bad("inspectionRequired must be true or false", 422);
  }
  const wanted = raw === true || raw === "true" || raw === "1";
  const res = await createOperationFromProcess(id, body, user);
  if (!wanted || res.status !== 201) return res;
  const created = (await res.clone().json().catch(() => ({}))) as { operationId?: unknown };
  const opId = posInt(created.operationId);
  if (!opId) return res;
  const updated = await prisma.jobcardOperation.updateMany({ where: { id: opId, jobcardId: id }, data: { inspectionRequired: true } });
  if (updated.count === 1) {
    await audit(user.email, "INSPECTION_REQUIRED", "JobcardOperation", opId, prisma, { userId: user.id, details: { inspectionRequired: true } });
  }
  return ok({ id: opId, operationId: opId, inspectionRequired: updated.count === 1 }, 201);
}

/** Jobcard drawing flow: PDF page assignment, revert, completion readiness, activity, process master. */
export const jobcardsExt: ApiExtension = {
  name: "jobcards",

  permission(method, segments) {
    const [a, b, c, d] = segments;
    if (a === "processes") {
      if (method === "GET" && !c) return { kind: "module", module: "processes", action: "read" };
      if (method === "POST" && !b) return { kind: "module", module: "processes", action: "write" };
      if (method === "PUT" && b && !c) return { kind: "module", module: "processes", action: "write" };
      return undefined;
    }
    if (a === "assignments") {
      if (method === "GET" && b === "context" && !c) return { kind: "module", module: "jobcardFlow", action: "read" };
      if (method === "POST" && b && c === "note" && !d) return { kind: "module", module: "jobcardFlow", action: "write" };
      return undefined;
    }
    if (a === "jobcards" && b && !d) {
      if (method === "POST" && c === "revert") return { kind: "roles", roles: ["ADMIN", "MANAGER"], label: "revert a completed jobcard" };
      if (method === "GET" && (c === "activity" || c === "readiness")) return { kind: "module", module: "jobcards", action: "read" };
      if (method === "POST" && c === "operations") return { kind: "module", module: "jobcardFlow", action: "write" };
    }
    return undefined;
  },

  async get(req: NextRequest, segments: string[], user: SessionUser) {
    const [a, b, c, d] = segments;
    try {
      if (a === "processes" && !c) {
        if (!b) return await listProcesses(req, user);
        return await getProcess(posInt(b) ?? 0);
      }
      if (a === "assignments" && b === "context" && !c) {
        return await drawingAssignContext(user, posInt(req.nextUrl.searchParams.get("attachmentId")) ?? 0);
      }
      if (a === "jobcards" && b && !d && (c === "activity" || c === "readiness")) {
        const id = posInt(b);
        const denied = await readableJobcard(user, id);
        if (denied) return denied;
        if (c === "readiness") return ok(await jobcardReadiness(prisma, id!));
        const type = req.nextUrl.searchParams.get("type") ?? "all";
        if (!ACTIVITY_TYPES.has(type)) return bad("type must be all, audit, note, assignment or task");
        return ok(await jobcardActivity(user, id!, type as ActivityType | "all"));
      }
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async post(_req: NextRequest, segments: string[], body: Record<string, unknown>, user: SessionUser) {
    const [a, b, c, d] = segments;
    try {
      if (a === "processes" && !b) return await createProcess(body, user);
      if (a === "assignments" && b && c === "note" && !d) {
        const id = posInt(b);
        if (!id) return bad("Invalid assignment id");
        return await addAssignmentNote(user, id, body);
      }
      if (a === "jobcards" && b && !d) {
        const id = posInt(b);
        if (c === "revert") {
          if (!id) return bad("Invalid jobcard id");
          return await revertJobcard(user, id, body);
        }
        if (c === "operations") {
          if (!id) return bad("Invalid jobcard id");
          return await addOperationWithInspection(id, body, user);
        }
      }
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },

  async put(_req: NextRequest, segments: string[], body: Record<string, unknown>, user: SessionUser) {
    const [a, b, c] = segments;
    try {
      if (a === "processes" && b && !c) return await updateProcess(posInt(b) ?? 0, body, user);
    } catch (error) {
      return errorResponse(error);
    }
    return null;
  },
};
