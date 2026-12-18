import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, ok, optionalStr, posInt } from "@/lib/api";
import { jobcardAccessError } from "@/lib/scoping";
import { notifyUsers } from "@/lib/notify";

export const OPERATION_TASK_INCLUDE = {
  user: { select: { id: true, name: true, email: true, role: true, departmentId: true } },
  operation: {
    select: {
      id: true,
      processName: true,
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

    let departmentId = posInt(body.departmentId) ?? operation.departmentId;
    if (user.role === "DEPARTMENT_HEAD") {
      if (!user.departmentId) throw new HttpError("Your account is not linked to a department", 403);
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
      data: { departmentId, instructions, status: operation.status === "COMPLETED" ? "IN_PROGRESS" : operation.status, completedAt: operation.status === "COMPLETED" ? null : operation.completedAt },
    });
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

async function refreshOperation(tx: Prisma.TransactionClient, operationId: number): Promise<void> {
  const operation = await tx.jobcardOperation.findUnique({
    where: { id: operationId },
    include: { assignees: { select: { status: true } } },
  });
  if (!operation) return;
  const tasks = operation.assignees;
  if (!tasks.length) return;
  const allDone = tasks.every((task) => ["COMPLETED", "CANCELLED"].includes(task.status));
  const allNotStarted = tasks.every((task) => task.status === "NOT_STARTED");
  const status = allDone ? "COMPLETED" : allNotStarted ? "NOT_STARTED" : "IN_PROGRESS";
  await tx.jobcardOperation.update({
    where: { id: operationId },
    data: { status, completedAt: allDone ? new Date() : null, startedAt: allNotStarted ? null : operation.startedAt ?? new Date() },
  });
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
    const toStatus = action === "start" ? "IN_PROGRESS" : action === "submit" ? "SUBMITTED" : action === "approve" ? "COMPLETED" : "REOPENED";
    const data: Prisma.JobcardOperationAssigneeUpdateInput = { status: toStatus };
    if (action === "start") data.startedAt = new Date();
    if (action === "submit") {
      data.submittedAt = new Date();
      data.submissionRemarks = remarks;
      data.reworkReason = null;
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
    await refreshOperation(tx, operation.id);
    if (action === "start" && operation.jobcard.status === "DRAFT") {
      await tx.jobcard.update({ where: { id: operation.jobcardId }, data: { status: "IN_PROGRESS", workStatus: "IN_PROGRESS" } });
    }
    await audit(user.email, action.toUpperCase(), "JobcardOperationAssignee", taskId, tx);
  });

  const task = await prisma.jobcardOperationAssignee.findUnique({
    where: { id: taskId },
    select: { userId: true, operation: { select: { department: { select: { headUserId: true } }, jobcard: { select: { projectEngineerId: true } } } } },
  });
  const reviewerIds = [task?.operation.department?.headUserId, task?.operation.jobcard.projectEngineerId].filter((id): id is number => Boolean(id));
  await notifyUsers(action === "submit" ? reviewerIds : task ? [task.userId] : [], {
    type: action === "submit" ? "APPROVAL" : "ASSIGNMENT",
    title: `Operation task ${action === "submit" ? "submitted" : action === "approve" ? "approved" : action === "rework" ? "returned for rework" : "started"}`,
    body: remarks ?? "Open My Work for the latest status.",
    link: action === "submit" ? "/department" : "/my-work",
  });
  return ok({ id: taskId });
}
