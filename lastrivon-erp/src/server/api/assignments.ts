import type { NextRequest } from "next/server";
import type { AssignmentStatus, Priority, Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, ok, optionalDate, posInt } from "@/lib/api";
import { notifyUsers } from "@/lib/notify";
import { jobcardAccessError } from "@/lib/scoping";
import { prioritySchema } from "@/lib/validation";

/** Attachment fields safe to return in API responses (never exposes `storedName`). */
export const PUBLIC_ATTACHMENT_SELECT = {
  id: true,
  refType: true,
  refId: true,
  category: true,
  filename: true,
  mimeType: true,
  size: true,
  uploadedById: true,
  createdAt: true,
} as const;

export const ASSIGNMENT_INCLUDE = {
  attachment: { select: PUBLIC_ATTACHMENT_SELECT },
  department: { select: { id: true, name: true, code: true } },
  assignedBy: { select: { id: true, name: true } },
  assignedTo: { select: { id: true, name: true, role: true } },
} as const;

const VALID_STATUSES = new Set<AssignmentStatus>(["ASSIGNED", "IN_PROGRESS", "COMPLETED", "REOPENED", "CANCELLED"]);

function parsePagesJson(raw: string | null): number[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(Number);
  } catch {
    /* ignore malformed */
  }
  return null;
}

export async function listAssignments(req: NextRequest, user: SessionUser): Promise<Response> {
  const sp = req.nextUrl.searchParams;
  const statusParam = sp.get("status");
  const scope = sp.get("scope");

  const where: Prisma.AssignmentWhereInput = {};
  if (statusParam && VALID_STATUSES.has(statusParam as AssignmentStatus)) {
    where.status = statusParam as AssignmentStatus;
  }

  // Only ADMIN and MANAGER have global visibility across all assignments.
  // Project Engineers see assignments on their own projects plus ones they sent/received.
  if (user.role === "ADMIN" || user.role === "MANAGER") {
    if (scope === "to") where.assignedToId = user.id;
    else if (scope === "by") where.assignedById = user.id;
  } else if (user.role === "PROJECT_ENGINEER") {
    const ownedJobcards = await prisma.jobcard.findMany({
      where: { projectEngineerId: user.id },
      select: { id: true },
    });
    const ownedIds = ownedJobcards.map((j) => j.id);
    if (scope === "to") {
      where.assignedToId = user.id;
    } else if (scope === "by") {
      where.assignedById = user.id;
    } else {
      where.OR = [
        { assignedToId: user.id },
        { assignedById: user.id },
        ...(ownedIds.length ? [{ attachment: { refType: "JOBCARD", refId: { in: ownedIds } } }] : []),
      ];
    }
  } else {
    where.OR = [{ assignedToId: user.id }, { assignedById: user.id }];
  }

  const items = await prisma.assignment.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: ASSIGNMENT_INCLUDE,
  });
  return ok(items);
}

export async function createAssignment(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role)) {
    return bad("Only Admin, Manager, Project Engineer or Department Head can delegate drawing work", 403);
  }
  const attachmentId = posInt(body.attachmentId);
  if (!attachmentId) return bad("Select a valid attachment");

  const att = await prisma.attachment.findUnique({ where: { id: attachmentId } });
  if (!att) return bad("Attachment not found", 404);
  if (att.refType !== "JOBCARD") {
    return bad("Drawing assignments are only supported on jobcard attachments", 400);
  }
  const jc = await prisma.jobcard.findUnique({ where: { id: att.refId } });
  if (!jc) return bad("Jobcard not found", 404);
  const denied = await jobcardAccessError(user, jc);
  if (denied) return denied;
  if (jc.status === "COMPLETED") return bad("Revert the job card before assigning or reopening work", 409);
  if (jc.status === "CANCELLED") return bad("Cannot assign or reopen work on a cancelled job card", 409);

  const assignedToId = posInt(body.assignedToId);
  if (!assignedToId) return bad("Select a valid assignee");
  const assignee = await prisma.user.findUnique({
    where: { id: assignedToId },
    select: { id: true, role: true, isActive: true, departmentId: true },
  });
  if (!assignee || !assignee.isActive) return bad("Assignee not found or inactive");
  if (assignee.id === user.id) return bad("You cannot assign a drawing to yourself");

  const requestedDeptId = body.departmentId ? posInt(body.departmentId) : null;
  if (requestedDeptId && assignee.departmentId !== requestedDeptId) {
    return bad("Selected department does not match the assignee's department");
  }

  const me = await prisma.user.findUnique({
    where: { id: user.id },
    select: { id: true, departmentId: true },
  });
  let departmentId: number | null = requestedDeptId;
  let parentAssignmentId: number | null = null;
  let parentAllowedPages: number[] | null = null;

  if ((user.role === "ADMIN" || user.role === "MANAGER") && (assignee.role === "ADMIN" || assignee.role === "MANAGER")) {
    return bad("Assign work to a project or shop-floor role, not another Admin/Manager", 422);
  }
  if (user.role === "PROJECT_ENGINEER") {
    if (assignee.role !== "DEPARTMENT_HEAD") return bad("Project Engineers may hand drawings only to a Department Head", 403);
  } else if (user.role === "DEPARTMENT_HEAD") {
    if (me?.departmentId == null) return bad("Your account is not assigned to a department", 403);
    if (assignee.departmentId !== me.departmentId) return bad("You can only assign work within your department", 403);
    if (assignee.role !== "OPERATOR" && assignee.role !== "STAFF") {
      return bad("Department Heads may delegate only to operators or staff in their department", 403);
    }
    departmentId = me.departmentId;

    const parentId = posInt(body.parentAssignmentId);
    if (!parentId) return bad("Choose the incoming Project Engineer assignment this work is being delegated from", 422);
    const parent = await prisma.assignment.findUnique({ where: { id: parentId } });
    if (!parent || parent.attachmentId !== att.id || parent.assignedToId !== user.id) {
      return bad("The selected source assignment does not belong to you or this drawing", 403);
    }
    if (parent.status === "COMPLETED" || parent.status === "CANCELLED") {
      return bad("This source assignment is closed; reopen it before delegating more work", 409);
    }
    parentAssignmentId = parent.id;
    parentAllowedPages = parsePagesJson(parent.pageNumbers);
  }
  if (departmentId == null && assignee.departmentId != null) departmentId = assignee.departmentId;

  let pages: number[] | null = null;
  if (body.pageNumbers !== undefined && body.pageNumbers !== null) {
    if (!Array.isArray(body.pageNumbers)) return bad("Pages must be a list of positive whole numbers");
    if (body.pageNumbers.length > 5000) return bad("A page assignment cannot contain more than 5,000 page numbers");
    if (body.pageNumbers.some((p) => !Number.isSafeInteger(Number(p)) || Number(p) < 1)) {
      return bad("Page numbers must be positive whole numbers (page numbering starts at 1)");
    }
    pages = Array.from(new Set<number>(body.pageNumbers.map((p) => Number(p)))).sort((x, y) => x - y);
    if (pages.length === 0) pages = null;
  }

  if (parentAllowedPages && (!pages || pages.some((p) => !parentAllowedPages!.includes(p)))) {
    return bad(`This source assignment covers pages ${parentAllowedPages.join(", ")}; choose only those pages to delegate`, 422);
  }

  const priority: Priority = prioritySchema.safeParse(body.priority).success
    ? (body.priority as Priority)
    : "MEDIUM";
  const dueDate = optionalDate(body.dueDate);
  const instructions = typeof body.instructions === "string" ? body.instructions.trim() || null : null;

  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.assignment.findMany({
      where: { attachmentId: att.id, assignedToId: assignee.id, status: { not: "CANCELLED" } },
      select: { id: true, pageNumbers: true },
    });
    const overlaps = existing.some((r) => {
      const oldPages = parsePagesJson(r.pageNumbers);
      if (!oldPages || !pages) return true;
      return pages.some((p) => oldPages.includes(p));
    });
    if (overlaps) {
      throw new HttpError(
        "These pages (or the whole PDF) are already assigned to this person. Choose a different page range or assignee.",
        409,
      );
    }

    if (parentAssignmentId) {
      const freshParent = await tx.assignment.findUnique({
        where: { id: parentAssignmentId },
        select: { status: true, assignedToId: true },
      });
      if (!freshParent || freshParent.assignedToId !== user.id || freshParent.status === "COMPLETED" || freshParent.status === "CANCELLED") {
        throw new HttpError("This source assignment was closed or changed; refresh and try again", 409);
      }
      const siblings = await tx.assignment.findMany({
        where: { parentAssignmentId, status: { not: "CANCELLED" } },
        select: { pageNumbers: true },
      });
      const siblingOverlap = siblings.some((r) => {
        const otherPages = parsePagesJson(r.pageNumbers);
        return !otherPages || !pages || pages.some((p) => otherPages.includes(p));
      });
      if (siblingOverlap) {
        throw new HttpError(
          "Those pages have already been delegated from this source assignment. Choose a non-overlapping range.",
          409,
        );
      }
    }

    const created = await tx.assignment.create({
      data: {
        attachmentId: att.id,
        assignedToId: assignee.id,
        assignedById: user.id,
        parentAssignmentId,
        instructions,
        priority,
        dueDate,
        pageNumbers: pages ? JSON.stringify(pages) : null,
        departmentId,
        status: "ASSIGNED",
      },
      include: ASSIGNMENT_INCLUDE,
    });
    await audit(user.email, "ASSIGN", "Assignment", created.id, tx);
    return created;
  });

  await notifyUsers([assignee.id], {
    type: "ASSIGNMENT",
    title: `Drawing assigned to you: ${att.filename}`,
    body: `${instructions || ""}${pages ? ` Pages ${pages.join(", ")}.` : " Entire PDF."}`.trim(),
    link: att.refType === "JOBCARD" ? `/jobcards/${att.refId}` : "/my-work",
  });
  return ok({ id: row.id, assignment: row }, 201);
}

export async function assignmentTransition(
  user: SessionUser,
  id: number,
  action: "start" | "complete" | "cancel",
  fromStatuses: AssignmentStatus[],
  toStatus: AssignmentStatus,
  timestampField: "startedAt" | "completedAt" | null,
  byAssigner = false,
  body: Record<string, unknown> = {},
): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const a = await tx.assignment.findUnique({ where: { id } });
    if (!a) throw new HttpError("Assignment not found", 404);
    const owner = byAssigner ? a.assignedById : a.assignedToId;
    if (owner !== user.id) {
      throw new HttpError(
        byAssigner ? "Only the person who assigned this can act on it" : "This assignment is not assigned to you",
        403,
      );
    }
    if (!fromStatuses.includes(a.status)) {
      throw new HttpError(`Cannot ${action} an assignment in ${a.status} status`, 409);
    }
    if (action === "complete" || action === "cancel") {
      const openChildren = await tx.assignment.count({
        where: { parentAssignmentId: id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
      });
      if (openChildren) {
        throw new HttpError(
          `${openChildren} delegated task(s) are still open. Close or cancel them before ${action === "complete" ? "completing" : "cancelling"} this assignment.`,
          409,
        );
      }
      if (action === "complete" && user.role === "DEPARTMENT_HEAD") {
        const children = await tx.assignment.findMany({
          where: { parentAssignmentId: id, status: { not: "CANCELLED" } },
          select: { pageNumbers: true },
        });
        if (!children.length) {
          throw new HttpError(
            "Delegate this work to at least one Operator/Staff member before completing your Department Head assignment",
            409,
          );
        }
        const required = parsePagesJson(a.pageNumbers);
        if (required) {
          const covered = new Set<number>(children.flatMap((child) => parsePagesJson(child.pageNumbers) ?? []));
          const missing = required.filter((page) => !covered.has(page));
          if (missing.length) throw new HttpError(`Pages ${missing.join(", ")} have not been delegated yet`, 409);
        }
      }
    }

    const data: Prisma.AssignmentUpdateManyMutationInput = { status: toStatus };
    if (timestampField === "startedAt") data.startedAt = new Date();
    if (timestampField === "completedAt") data.completedAt = new Date();
    if (action === "complete") {
      data.completionRemarks = typeof body.completionRemarks === "string" ? body.completionRemarks.trim() || null : null;
    }

    const claim = await tx.assignment.updateMany({
      where: {
        id,
        ...(byAssigner ? { assignedById: user.id } : { assignedToId: user.id }),
        status: { in: fromStatuses },
      },
      data,
    });
    if (claim.count !== 1) {
      throw new HttpError("Assignment changed before this action completed; refresh and try again", 409);
    }
    await audit(user.email, action.toUpperCase(), "Assignment", id, tx);
    return a;
  });

  if (action === "complete") {
    await notifyUsers([result.assignedById], {
      type: "ASSIGNMENT",
      title: `Assignment #${result.id} marked completed`,
      body: "The assignee closed this drawing assignment.",
      link: "/my-work",
    });
  }
  return ok({ id });
}

export async function assignmentReopen(user: SessionUser, id: number): Promise<Response> {
  const notifications: { userId: number; parentId: number }[] = [];

  await prisma.$transaction(async (tx) => {
    const a = await tx.assignment.findUnique({ where: { id }, include: { attachment: true } });
    if (!a) throw new HttpError("Assignment not found", 404);
    if (a.assignedById !== user.id) throw new HttpError("Only the person who assigned this can reopen it", 403);
    if (a.status !== "COMPLETED") throw new HttpError(`Cannot reopen an assignment in ${a.status} status`, 409);
    if (a.attachment.refType === "JOBCARD") {
      const jc = await tx.jobcard.findUnique({ where: { id: a.attachment.refId } });
      if (jc && jc.status === "COMPLETED") {
        throw new HttpError("Revert the job card before reopening work on it", 409);
      }
      if (jc && jc.status === "CANCELLED") {
        throw new HttpError("Cannot reopen work on a cancelled job card", 409);
      }
    }
    const claim = await tx.assignment.updateMany({
      where: { id, assignedById: user.id, status: "COMPLETED" },
      data: { status: "REOPENED", completedAt: null },
    });
    if (claim.count !== 1) {
      throw new HttpError("Assignment changed before it could be reopened; refresh and try again", 409);
    }
    await audit(user.email, "REOPEN", "Assignment", id, tx);

    let parentId = a.parentAssignmentId;
    while (parentId) {
      const parent = await tx.assignment.findUnique({ where: { id: parentId } });
      if (!parent) break;
      const reopened = await tx.assignment.updateMany({
        where: { id: parent.id, status: "COMPLETED" },
        data: { status: "REOPENED", completedAt: null },
      });
      if (reopened.count) {
        await audit(user.email, "REOPEN", "Assignment", parent.id, tx);
        notifications.push({ userId: parent.assignedById, parentId: parent.id });
      }
      parentId = parent.parentAssignmentId;
    }
  });

  for (const n of notifications) {
    await notifyUsers([n.userId], {
      type: "ASSIGNMENT",
      title: `Assignment #${n.parentId} reopened`,
      body: `A delegated drawing task was reopened by ${user.name}.`,
      link: "/my-projects",
    });
  }
  return ok({ id });
}
