import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, ok, optionalStr, posInt } from "@/lib/api";
import { jobcardAccessError } from "@/lib/scoping";
import { notifyUsers } from "@/lib/notify";
import { isProcessStage, stageLabel } from "@/lib/processStages";
import {
  OperationGateError,
  afterTaskStatusChangeTx,
  assertTaskMayStartTx,
  gateErrorResponse,
  notifyTaskStatusEffects,
  type TaskStatusEffects,
} from "./operationEntries";

export const OPERATION_TASK_INCLUDE = {
  user: { select: { id: true, name: true, email: true, role: true, departmentId: true } },
  operation: {
    select: {
      id: true,
      processName: true,
      processId: true,
      stage: true,
      requiresApproval: true,
      sequence: true,
      status: true,
      instructions: true,
      departmentId: true,
      jobcardId: true,
      jobcard: { select: { id: true, number: true, itemDescription: true, projectEngineerId: true, status: true } },
      department: { select: { id: true, name: true } },
    },
  },
  events: { orderBy: { createdAt: "desc" }, take: 30, include: { actor: { select: { id: true, name: true } } } },
} as const;

export async function assignOperationTasks(
  jcId: number,
  operationId: number,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  if (!["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role)) {
    return bad("Only a manager, Project Engineer or Department Head can assign operation tasks", 403);
  }
  const rawIds = Array.isArray(body.userIds) ? body.userIds : [];
  const userIds = [...new Set(rawIds.map(posInt).filter((id): id is number => Boolean(id)))];
  if (!userIds.length || userIds.length > 50 || userIds.length !== rawIds.length) {
    return bad("Choose between 1 and 50 valid, distinct assignees");
  }
  const instructions = optionalStr(body.instructions);

  const result = await prisma.$transaction(async (tx) => {
    const jc = await tx.jobcard.findUnique({ where: { id: jcId } });
    if (!jc) throw new HttpError("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc, tx);
    if (denied) throw denied;
    if (["COMPLETED", "CANCELLED"].includes(jc.status)) throw new HttpError("Reopen the jobcard before assigning work", 409);
    const operation = await tx.jobcardOperation.findUnique({ where: { id: operationId } });
    if (!operation || operation.jobcardId !== jcId) throw new HttpError("Operation not found on this jobcard", 404);

    if (user.role === "PROJECT_ENGINEER" && jc.projectEngineerId !== user.id) {
      throw new HttpError("Only the project's own Project Engineer can assign its operations", 403);
    }
    let departmentId = posInt(body.departmentId) ?? operation.departmentId;
    if (user.role === "DEPARTMENT_HEAD") {
      if (!user.departmentId) throw new HttpError("Your account is not linked to a department", 403);
      // A DH may claim an unrouted operation for their department, but must not
      // take over (and silently re-route) another department's operation.
      if (operation.departmentId != null && operation.departmentId !== user.departmentId) {
        throw new HttpError("This operation is routed to another department", 403);
      }
      departmentId = user.departmentId;
    }
    if (!departmentId) throw new HttpError("Choose a department for this operation", 422);
    const department = await tx.department.findUnique({ where: { id: departmentId }, select: { id: true, isActive: true } });
    if (!department?.isActive) throw new HttpError("Choose an active department", 422);

    const assignees = await tx.user.findMany({
      where: { id: { in: userIds }, isActive: true, role: { in: ["OPERATOR", "STAFF"] }, departmentId },
      select: { id: true },
    });
    if (assignees.length !== userIds.length) {
      throw new HttpError("Every assignee must be an active Operator/Staff member in the selected department", 422);
    }

    await tx.jobcardOperation.update({
      where: { id: operationId },
      data: {
        departmentId,
        // Absent instructions keep the operation's existing routing notes.
        ...(body.instructions !== undefined ? { instructions } : {}),
        status: operation.status === "COMPLETED" ? "IN_PROGRESS" : operation.status, completedAt: operation.status === "COMPLETED" ? null : operation.completedAt },
    });
    // Round 3 · B7: reopening a completed operation for new operators is refused once a later sequence started.
    if (operation.status === "COMPLETED") await afterTaskStatusChangeTx(tx, jcId, operationId, "COMPLETED", "IN_PROGRESS", user);
    const createdIds: number[] = [];
    for (const userId of userIds) {
      const existing = await tx.jobcardOperationAssignee.findUnique({ where: { operationId_userId: { operationId, userId } } });
      if (existing) {
        if (["COMPLETED", "CANCELLED"].includes(existing.status)) {
          throw new HttpError(`Assignee #${userId} already has a closed task on this operation`, 409);
        }
        continue;
      }
      const task = await tx.jobcardOperationAssignee.create({
        data: { operationId, userId, instructions, status: "NOT_STARTED" },
      });
      await tx.jobcardOperationTaskEvent.create({
        data: { taskId: task.id, actorId: user.id, action: "ASSIGN", toStatus: "NOT_STARTED", remarks: instructions },
      });
      createdIds.push(task.id);
    }
    await audit(user.email, "ASSIGN_TASKS", "JobcardOperation", operationId, tx);
    return { createdIds, userIds };
  });

  await notifyUsers(result.userIds, {
    type: "ASSIGNMENT",
    title: "New operation task assigned",
    body: instructions ?? "Open My Work to see the operation and instructions.",
    link: "/my-work",
  });
  return ok({ id: operationId, taskIds: result.createdIds }, 201);
}

/** Recompute an operation's status from its tasks; returns the change (null when it has no tasks). */
async function refreshOperation(tx: Prisma.TransactionClient, operationId: number): Promise<{ from: string; to: string } | null> {
  const operation = await tx.jobcardOperation.findUnique({
    where: { id: operationId },
    include: { assignees: { select: { status: true } } },
  });
  if (!operation) return null;
  const tasks = operation.assignees;
  if (!tasks.length) return null;
  const allDone = tasks.every((task) => ["COMPLETED", "CANCELLED"].includes(task.status));
  const allNotStarted = tasks.every((task) => task.status === "NOT_STARTED");
  const status = allDone ? "COMPLETED" : allNotStarted ? "NOT_STARTED" : "IN_PROGRESS";
  await tx.jobcardOperation.update({
    where: { id: operationId },
    data: { status, completedAt: allDone ? new Date() : null, startedAt: allNotStarted ? null : operation.startedAt ?? new Date() },
  });
  return { from: operation.status, to: status };
}

export async function operationTaskAction(
  user: SessionUser,
  taskId: number,
  action: "start" | "submit" | "approve" | "rework",
  body: Record<string, unknown>,
): Promise<Response> {
  const remarks = optionalStr(body.remarks ?? body.submissionRemarks ?? body.reworkReason);
  if (["submit", "rework"].includes(action) && !remarks) {
    throw new HttpError(action === "submit" ? "Submission remarks are required" : "A rework reason is required", 422);
  }

  let selfCompleted = false;
  let effects: TaskStatusEffects | null = null;
  try {
  await prisma.$transaction(async (tx) => {
    const task = await tx.jobcardOperationAssignee.findUnique({
      where: { id: taskId },
      include: { operation: { include: { jobcard: true } } },
    });
    if (!task) throw new HttpError("Operation task not found", 404);
    const { operation } = task;
    if (["COMPLETED", "CANCELLED"].includes(operation.jobcard.status)) {
      throw new HttpError("Reopen the jobcard before changing its tasks", 409);
    }

    const ownTask = task.userId === user.id;
    const departmentReviewer = user.role === "DEPARTMENT_HEAD" && user.departmentId != null && operation.departmentId === user.departmentId;
    const engineerReviewer = user.role === "PROJECT_ENGINEER" && operation.jobcard.projectEngineerId === user.id;
    const reviewer = isManager(user) || departmentReviewer || engineerReviewer;
    if (["start", "submit"].includes(action) && !ownTask) throw new HttpError("This operation task is not assigned to you", 403);
    if (["approve", "rework"].includes(action) && !reviewer) throw new HttpError("You are not the reviewer for this department operation", 403);
    if (["approve", "rework"].includes(action) && ownTask && !isManager(user)) {
      throw new HttpError("You cannot review your own operation task", 403);
    }

    const allowed = action === "start"
      ? ["NOT_STARTED", "REOPENED"]
      : action === "submit"
        ? ["IN_PROGRESS"]
        : action === "approve"
          ? ["SUBMITTED"]
          : ["SUBMITTED", "COMPLETED"];
    if (!allowed.includes(task.status)) throw new HttpError(`Cannot ${action} a task in ${task.status} status`, 409);
    // Round 3 · B6/B7: starting the first task starts the operation — work-order release and sequence gates.
    if (action === "start") await assertTaskMayStartTx(tx, operation.jobcard, operation, user);
    // Process-master steps that do not need a sign-off complete on submission.
    // Legacy operations (no process link) keep the department review step.
    const autoComplete = action === "submit" && operation.processId !== null && !operation.requiresApproval;
    selfCompleted = autoComplete;
    const toStatus = action === "start"
      ? "IN_PROGRESS"
      : action === "submit"
        ? (autoComplete ? "COMPLETED" : "SUBMITTED")
        : action === "approve" ? "COMPLETED" : "REOPENED";
    const data: Prisma.JobcardOperationAssigneeUpdateInput = { status: toStatus };
    if (action === "start") data.startedAt = new Date();
    if (action === "submit") {
      data.submittedAt = new Date();
      data.submissionRemarks = remarks;
      data.reworkReason = null;
      if (autoComplete) data.completedAt = new Date();
    }
    if (action === "approve") {
      data.reviewedAt = new Date();
      data.completedAt = new Date();
      data.reviewRemarks = remarks;
      data.reworkReason = null;
    }
    if (action === "rework") {
      data.reviewedAt = new Date();
      data.submittedAt = null;
      data.completedAt = null;
      data.reworkReason = remarks;
      data.revision = { increment: 1 };
    }
    const claim = await tx.jobcardOperationAssignee.updateMany({ where: { id: taskId, status: task.status }, data });
    if (claim.count !== 1) throw new HttpError("Task changed before this action; refresh and try again", 409);
    await tx.jobcardOperationTaskEvent.create({
      data: { taskId, actorId: user.id, action: action.toUpperCase(), fromStatus: task.status, toStatus, remarks },
    });
    const change = await refreshOperation(tx, operation.id);
    // Round 3 · B7: starter / qtyIn / project start, completion gate, default entry and in-process QC.
    if (change) {
      effects = await afterTaskStatusChangeTx(tx, operation.jobcardId, operation.id, change.from, change.to, user, {
        starterId: task.userId,
        overrideReason: optionalStr(body.overrideReason),
      });
    }
    if (action === "start" && operation.jobcard.status === "DRAFT") {
      await tx.jobcard.update({ where: { id: operation.jobcardId }, data: { status: "IN_PROGRESS", workStatus: "IN_PROGRESS" } });
    }
    await audit(user.email, action.toUpperCase(), "JobcardOperationAssignee", taskId, tx);
  });
  } catch (error) {
    if (error instanceof OperationGateError) return gateErrorResponse(error);
    throw error;
  }
  await notifyTaskStatusEffects(effects);

  const task = await prisma.jobcardOperationAssignee.findUnique({
    where: { id: taskId },
    select: { userId: true, operation: { select: { department: { select: { headUserId: true } }, jobcard: { select: { projectEngineerId: true } } } } },
  });
  const reviewerIds = [task?.operation.department?.headUserId, task?.operation.jobcard.projectEngineerId].filter((id): id is number => Boolean(id));
  await notifyUsers(action === "submit" ? reviewerIds : task ? [task.userId] : [], {
    type: action === "submit" && !selfCompleted ? "APPROVAL" : "ASSIGNMENT",
    title: `Operation task ${action === "submit" ? (selfCompleted ? "completed" : "submitted") : action === "approve" ? "approved" : action === "rework" ? "returned for rework" : "started"}`,
    body: remarks ?? "Open My Work for the latest status.",
    link: action === "submit" ? "/department" : "/my-work",
  });
  const done = effects as TaskStatusEffects | null;
  return ok({
    id: taskId,
    status: selfCompleted ? "COMPLETED" : undefined,
    qualityCheck: done?.qualityCheck ? { id: done.qualityCheck.id, number: done.qualityCheck.number } : null,
    warnings: done?.warnings ?? [],
  });
}

/**
 * Add a department task (jobcard operation) from the Process master — or a custom
 * step — and optionally hand it to operators in one go. Department Heads add tasks
 * only for their own department; a Project Engineer only on projects they own.
 */
export async function createOperationFromProcess(
  jcId: number,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  if (!["ADMIN", "MANAGER", "STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role)) {
    return bad("Only a manager, staff, Project Engineer or Department Head can add department tasks", 403);
  }
  const processId = body.processId === undefined || body.processId === null || body.processId === "" ? null : posInt(body.processId);
  if (body.processId !== undefined && body.processId !== null && body.processId !== "" && !processId) return bad("Choose a valid process");
  const customName = optionalStr(body.processName);
  if (!processId && !customName) return bad("Choose a process from the master (or type a custom step name)", 422);
  if (customName && customName.length > 120) return bad("Step name is limited to 120 characters", 422);
  const rawIds = Array.isArray(body.userIds) ? body.userIds : [];
  const userIds = [...new Set(rawIds.map(posInt).filter((id): id is number => Boolean(id)))];
  if (userIds.length !== rawIds.length || userIds.length > 50) return bad("Choose up to 50 valid, distinct operators");
  const instructions = optionalStr(body.instructions);
  const machineName = optionalStr(body.machineName);
  let estimatedHours: number | null = null;
  if (body.estimatedHours !== undefined && body.estimatedHours !== null && body.estimatedHours !== "") {
    estimatedHours = Number(body.estimatedHours);
    if (!Number.isFinite(estimatedHours) || estimatedHours < 0 || estimatedHours > 10000) return bad("Estimated hours must be between 0 and 10000", 422);
  }

  const result = await prisma.$transaction(async (tx) => {
    const jc = await tx.jobcard.findUnique({ where: { id: jcId } });
    if (!jc) throw new HttpError("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc, tx);
    if (denied) throw denied;
    if (["COMPLETED", "CANCELLED"].includes(jc.status)) throw new HttpError("Revert the jobcard before adding tasks", 409);
    if (user.role === "PROJECT_ENGINEER" && jc.projectEngineerId !== user.id) {
      throw new HttpError("Only the project's own Project Engineer can add its tasks", 403);
    }

    const process = processId ? await tx.process.findUnique({ where: { id: processId } }) : null;
    if (processId && !process) throw new HttpError("Process not found", 404);
    if (process && !process.isActive) throw new HttpError(`Process ${process.code} is inactive`, 422);

    let departmentId = posInt(body.departmentId) ?? process?.departmentId ?? null;
    if (user.role === "DEPARTMENT_HEAD") {
      const myDepartmentId = user.departmentId
        ?? (await tx.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId
        ?? null;
      if (!myDepartmentId) throw new HttpError("Your account is not linked to a department", 403);
      if (process?.departmentId && process.departmentId !== myDepartmentId) {
        throw new HttpError("This process belongs to another department", 403);
      }
      departmentId = myDepartmentId;
    }
    if (departmentId) {
      const department = await tx.department.findUnique({ where: { id: departmentId }, select: { isActive: true } });
      if (!department?.isActive) throw new HttpError("Choose an active department", 422);
    }
    if (userIds.length && !departmentId) throw new HttpError("Choose the department whose operators will do this task", 422);

    let stage: string | null = process?.stage ?? null;
    if (body.stage !== undefined && body.stage !== null && body.stage !== "") {
      if (!isProcessStage(body.stage)) throw new HttpError("Choose one of the 17 workflow stages", 422);
      stage = body.stage;
    }
    const requiresApproval = body.requiresApproval === undefined || body.requiresApproval === null || body.requiresApproval === ""
      ? (process ? process.requiresApproval : true)
      : body.requiresApproval === true || body.requiresApproval === "true" || body.requiresApproval === "1";

    if (userIds.length) {
      const operators = await tx.user.findMany({
        where: { id: { in: userIds }, isActive: true, role: { in: ["OPERATOR", "STAFF"] }, departmentId: departmentId ?? -1 },
        select: { id: true },
      });
      if (operators.length !== userIds.length) {
        throw new HttpError("Every assignee must be an active Operator/Staff member of the task's department", 422);
      }
    }

    // Round 3 · B7: a routed jobcard (every sequence a multiple of 10) gets the next ten; others the next number.
    const existing = await tx.jobcardOperation.findMany({ where: { jobcardId: jcId }, select: { sequence: true } });
    const lastSequence = existing.reduce((max, row) => Math.max(max, row.sequence), 0);
    const tens = existing.length > 0 && existing.every((row) => row.sequence > 0 && row.sequence % 10 === 0);
    const inspectionRequired = body.inspectionRequired === true || body.inspectionRequired === "true" || body.inspectionRequired === "1" || body.inspectionRequired === 1;
    const operation = await tx.jobcardOperation.create({
      data: {
        jobcardId: jcId,
        sequence: tens ? Math.floor(lastSequence / 10) * 10 + 10 : lastSequence + 1,
        inspectionRequired,
        processName: customName ?? process!.name,
        processId: process?.id ?? null,
        stage,
        requiresApproval,
        departmentId,
        machineName,
        instructions,
        estimatedHours: estimatedHours ?? (process?.standardHours === null || process?.standardHours === undefined ? null : Number(process.standardHours)),
        status: "NOT_STARTED",
      },
    });
    for (const userId of userIds) {
      const task = await tx.jobcardOperationAssignee.create({ data: { operationId: operation.id, userId, instructions, status: "NOT_STARTED" } });
      await tx.jobcardOperationTaskEvent.create({
        data: { taskId: task.id, actorId: user.id, action: "ASSIGN", toStatus: "NOT_STARTED", remarks: instructions },
      });
    }
    // A new step reopens the "all operations done" testing state.
    if (jc.workStatus === "TESTING") await tx.jobcard.update({ where: { id: jcId }, data: { workStatus: "IN_PROGRESS" } });
    await audit(user.email, "ADD_OPERATION", "JobcardOperation", operation.id, tx, {
      userId: user.id,
      details: { sequence: operation.sequence, processName: operation.processName, inspectionRequired, assignees: userIds.length },
    });
    await audit(user.email, "ADD_TASK", "Jobcard", jcId, tx);
    return { operation, jobcardNumber: jc.number };
  });

  if (userIds.length) {
    await notifyUsers(userIds, {
      type: "ASSIGNMENT",
      title: `New task: ${result.operation.processName} (${result.jobcardNumber})`,
      body: `${stageLabel(result.operation.stage)}${result.operation.requiresApproval ? " · needs approval" : ""}${instructions ? ` · ${instructions}` : ""}`,
      link: "/my-work",
    });
  }
  return ok({ id: result.operation.id, operationId: result.operation.id }, 201);
}
