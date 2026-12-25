import type { NextRequest } from "next/server";
import type { AssignmentStatus, Priority, Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, ok, optionalDate, optionalStr, posInt } from "@/lib/api";
import { notifyUsers } from "@/lib/notify";
import { jobcardAccessError, jobcardWriteAccessError } from "@/lib/scoping";
import { prioritySchema } from "@/lib/validation";
import { ensureAttachmentPageCount } from "@/lib/attachments";
import { formatPageRanges, pageChip } from "@/components/pdf/pageRanges";

/** Attachment fields safe to return in API responses (never exposes `storedName`). */
export const PUBLIC_ATTACHMENT_SELECT = {
  id: true,
  refType: true,
  refId: true,
  category: true,
  filename: true,
  mimeType: true,
  size: true,
  pageCount: true,
  uploadedById: true,
  createdAt: true,
} as const;

export const ASSIGNMENT_INCLUDE = {
  attachment: { select: PUBLIC_ATTACHMENT_SELECT },
  department: { select: { id: true, name: true, code: true } },
  assignedBy: { select: { id: true, name: true } },
  assignedTo: { select: { id: true, name: true, role: true } },
  reviewedBy: { select: { id: true, name: true } },
  reviewEvents: { orderBy: { createdAt: "desc" }, take: 30, include: { actor: { select: { id: true, name: true } } } },
} as const;

const VALID_STATUSES = new Set<AssignmentStatus>(["ASSIGNED", "IN_PROGRESS", "SUBMITTED", "COMPLETED", "REOPENED", "CANCELLED"]);

function optionalRemarks(body: Record<string, unknown>): string | null {
  const value = body.remarks ?? body.completionRemarks ?? body.reworkReason;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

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

function pagesOverlap(left: number[] | null, right: number[] | null): boolean {
  // null means the whole document, which overlaps every page range.
  return !left || !right || left.some((page) => right.includes(page));
}

type OverlapAssignment = {
  id: number;
  pageNumbers: string | null;
  parentAssignmentId: number | null;
  departmentId?: number | null;
  assignedTo: { name: string; role: string };
};

/** Pages two grants share (null = whole document on either side). */
function sharedPages(left: number[] | null, right: number[] | null): number[] | null {
  if (!left) return right;
  if (!right) return left;
  return left.filter((page) => right.includes(page));
}

function overlapMessage(row: OverlapAssignment & { department?: { name: string } | null }, pages: number[] | null): string {
  const shared = sharedPages(parsePagesJson(row.pageNumbers), pages);
  const where = row.department?.name ? ` in ${row.department.name}` : "";
  const what = shared && shared.length ? pageChip(shared) : "the whole PDF";
  return `These pages (${what}) are already assigned to ${row.assignedTo.name}${where}. Choose a disjoint page range.`;
}

/**
 * Validate a requested page list against the drawing's page count (lazy-backfilled).
 * Unknown counts (unreadable / legacy files) skip the ceiling check.
 */
async function assertPagesWithinDocument(
  attachment: { id: number; mimeType: string; storedName: string; pageCount: number | null },
  pages: number[] | null,
): Promise<void> {
  if (!pages || !pages.length) return;
  const count = await ensureAttachmentPageCount(attachment, prisma);
  if (!count) return;
  const beyond = pages.filter((page) => page > count);
  if (beyond.length) {
    throw new HttpError(
      `This drawing has ${count} page${count === 1 ? "" : "s"}; ${beyond.length === 1 ? `page ${beyond[0]} does not exist` : `pages ${formatPageRanges(beyond)} do not exist`}`,
      422,
    );
  }
}

function isLeafAssignment(row: OverlapAssignment, ancestors: ReadonlySet<number> = new Set()): boolean {
  // A DH assignment coordinates its operator children; it is not a parallel leaf.
  // Direct operator/staff/PE assignments have no parent but are still leaves,
  // except for the chain the new row is being delegated from.
  return row.assignedTo.role !== "DEPARTMENT_HEAD" && !ancestors.has(row.id);
}

/** The assignment ids a new delegated row descends from (its parent and upwards). */
async function ancestorChain(tx: DbClient, parentId: number | null): Promise<Set<number>> {
  const ids = new Set<number>();
  let current = parentId;
  while (current && !ids.has(current) && ids.size < 50) {
    ids.add(current);
    const row = await tx.assignment.findUnique({ where: { id: current }, select: { parentAssignmentId: true } });
    current = row?.parentAssignmentId ?? null;
  }
  return ids;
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
  // Handing a drawing down the chain is a jobcard write. Admin/Manager and the
  // owning PE may start a chain; a DH or a non-owner PE may only pass on the
  // pages of a live assignment they themselves received (checked below).
  const writeDenied = jobcardWriteAccessError(user, jc);
  const delegatingOwnWork = Boolean(writeDenied) && (user.role === "DEPARTMENT_HEAD" || user.role === "PROJECT_ENGINEER");
  if (writeDenied && !delegatingOwnWork) return writeDenied;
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
    if (delegatingOwnWork) {
      const open = await prisma.assignment.findMany({
        where: { attachmentId: att.id, assignedToId: user.id, status: { notIn: ["SUBMITTED", "COMPLETED", "CANCELLED"] } },
        select: { id: true, pageNumbers: true },
      });
      const requestedParent = posInt(body.parentAssignmentId);
      const parent = requestedParent ? open.find((row) => row.id === requestedParent) : open.length === 1 ? open[0] : undefined;
      if (!parent) {
        return bad("Only the project's own Project Engineer can assign this drawing; you may only pass on pages assigned to you", 403);
      }
      parentAssignmentId = parent.id;
      parentAllowedPages = parsePagesJson(parent.pageNumbers);
    }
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
    if (["SUBMITTED", "COMPLETED", "CANCELLED"].includes(parent.status)) {
      return bad("This source assignment is submitted or closed; return it to rework before delegating more work", 409);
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
    return bad(`This source assignment covers pages ${formatPageRanges(parentAllowedPages)}; choose only those pages to delegate`, 422);
  }
  await assertPagesWithinDocument(att, pages);

  const priority: Priority = prioritySchema.safeParse(body.priority).success
    ? (body.priority as Priority)
    : "MEDIUM";
  const dueDate = optionalDate(body.dueDate);
  const instructions = typeof body.instructions === "string" ? body.instructions.trim() || null : null;

  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.assignment.findMany({
      where: { attachmentId: att.id, status: { not: "CANCELLED" } },
      select: {
        id: true, pageNumbers: true, parentAssignmentId: true, departmentId: true,
        assignedTo: { select: { name: true, role: true } }, department: { select: { name: true } },
      },
    });
    const ancestors = await ancestorChain(tx, parentAssignmentId);
    // Page locks are per department (UTech parity): a page Machining already holds
    // can still go to Fabrication, but never twice inside one department.
    const candidates = existing.filter((row) => {
      if (row.departmentId !== departmentId) return false;
      if (parentAssignmentId) return isLeafAssignment(row, ancestors);
      // Preserve root-to-root protection for a new DH coordination assignment.
      if (assignee.role === "DEPARTMENT_HEAD") return row.parentAssignmentId === null;
      // A direct operator/staff leaf must see both roots and delegated children.
      return true;
    });
    const overlap = candidates.find((row) => pagesOverlap(parsePagesJson(row.pageNumbers), pages));
    if (overlap) throw new HttpError(overlapMessage(overlap, pages), 409);

    if (parentAssignmentId) {
      const freshParent = await tx.assignment.findUnique({
        where: { id: parentAssignmentId },
        select: { status: true, assignedToId: true },
      });
      if (!freshParent || freshParent.assignedToId !== user.id || ["SUBMITTED", "COMPLETED", "CANCELLED"].includes(freshParent.status)) {
        throw new HttpError("This source assignment was submitted, closed or changed; refresh and try again", 409);
      }
      // The overlap query above covers direct leaves and every non-cancelled
      // child on this drawing, so parallel operators cannot receive duplicate work.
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
    await tx.assignmentEvent.create({
      data: { assignmentId: created.id, actorId: user.id, action: "ASSIGN", toStatus: "ASSIGNED", remarks: `${pageChip(pages)}${instructions ? ` · ${instructions}` : ""}` },
    });
    await audit(user.email, "ASSIGN", "Assignment", created.id, tx);
    return created;
  });

  await notifyUsers([assignee.id], {
    type: "ASSIGNMENT",
    title: `Drawing assigned to you: ${att.filename}`,
    body: `${instructions || ""}${pages ? ` Pages ${formatPageRanges(pages)}.` : " Entire PDF."}`.trim(),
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
  // Backwards-compatible endpoint: "complete" now means the assignee submitted
  // work for review. Only the assigner can mark it COMPLETED via approve.
  if (action === "complete") return assignmentSubmit(user, id, body);

  await prisma.$transaction(async (tx) => {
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
    if (action === "cancel") {
      const openChildren = await tx.assignment.count({
        where: { parentAssignmentId: id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
      });
      if (openChildren) {
        throw new HttpError(`${openChildren} delegated task(s) are still open. Close or cancel them before cancelling this assignment.`, 409);
      }
    }

    const data: Prisma.AssignmentUpdateManyMutationInput = { status: toStatus };
    if (timestampField === "startedAt") data.startedAt = new Date();
    if (timestampField === "completedAt") data.completedAt = new Date();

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
    await tx.assignmentEvent.create({
      data: { assignmentId: id, actorId: user.id, action: action.toUpperCase(), fromStatus: a.status, toStatus, remarks: optionalRemarks(body) },
    });
    await audit(user.email, action.toUpperCase(), "Assignment", id, tx);
    return a;
  });

  return ok({ id });
}

export async function assignmentReopen(
  user: SessionUser,
  id: number,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return assignmentReview(user, id, "rework", body);
}

/** Assignee submits work; submission is deliberately not the same as approval. */
export async function assignmentSubmit(
  user: SessionUser,
  id: number,
  body: Record<string, unknown> = {},
): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const a = await tx.assignment.findUnique({ where: { id } });
    if (!a) throw new HttpError("Assignment not found", 404);
    if (a.assignedToId !== user.id) throw new HttpError("This assignment is not assigned to you", 403);
    if (a.status !== "IN_PROGRESS") throw new HttpError(`Start the assignment before submitting it (current: ${a.status})`, 409);

    const children = await tx.assignment.findMany({
      where: { parentAssignmentId: id, status: { not: "CANCELLED" } },
      select: { status: true, pageNumbers: true },
    });
    // Anyone who passed work on (DH → operator, or an assigned PE → DH) submits
    // only after every delegated child has been reviewed and approved.
    const waitingChildren = children.filter((child) => child.status !== "COMPLETED");
    if (user.role !== "DEPARTMENT_HEAD" && waitingChildren.length) {
      throw new HttpError(`${waitingChildren.length} delegated task(s) are not approved yet`, 409);
    }
    if (user.role === "DEPARTMENT_HEAD") {
      if (!children.length) throw new HttpError("Delegate this work to at least one operator before submitting it", 409);
      const waiting = waitingChildren;
      if (waiting.length) throw new HttpError(`${waiting.length} operator task(s) are not approved yet`, 409);
      const required = parsePagesJson(a.pageNumbers);
      if (required) {
        const covered = new Set<number>();
        for (const child of children) {
          const pages = parsePagesJson(child.pageNumbers);
          if (!pages) for (const page of required) covered.add(page);
          else for (const page of pages) covered.add(page);
        }
        const missing = required.filter((page) => !covered.has(page));
        if (missing.length) throw new HttpError(`${missing.length === 1 ? "Page" : "Pages"} ${formatPageRanges(missing)} ${missing.length === 1 ? "has" : "have"} not been delegated and approved yet`, 409);
      }
    }

    const remarks = optionalRemarks(body);
    const claim = await tx.assignment.updateMany({
      where: { id, assignedToId: user.id, status: "IN_PROGRESS" },
      data: {
        status: "SUBMITTED",
        submittedAt: new Date(),
        completedAt: null,
        completionRemarks: remarks,
        reworkReason: null,
      },
    });
    if (claim.count !== 1) throw new HttpError("Assignment changed before submission; refresh and try again", 409);
    await tx.assignmentEvent.create({
      data: { assignmentId: id, actorId: user.id, action: "SUBMIT", fromStatus: a.status, toStatus: "SUBMITTED", remarks },
    });
    await audit(user.email, "SUBMIT", "Assignment", id, tx);
  });

  const a = await prisma.assignment.findUnique({ where: { id }, select: { assignedById: true } });
  if (a) {
    await notifyUsers([a.assignedById], {
      type: "APPROVAL",
      title: `Assignment #${id} submitted for review`,
      body: "Open My Work / Department to approve it or send it back with a rework reason.",
      link: user.role === "DEPARTMENT_HEAD" ? "/my-projects" : "/department",
    });
  }
  return ok({ id, status: "SUBMITTED" });
}

/** The person who delegated the work reviews the submission and records history. */
export async function assignmentReview(
  user: SessionUser,
  id: number,
  action: "approve" | "rework",
  body: Record<string, unknown> = {},
): Promise<Response> {
  const reason = optionalRemarks(body);
  if (action === "rework" && !reason) throw new HttpError("A rework reason is required", 422);

  await prisma.$transaction(async (tx) => {
    const a = await tx.assignment.findUnique({ where: { id }, include: { attachment: true } });
    if (!a) throw new HttpError("Assignment not found", 404);
    if (a.assignedById !== user.id) throw new HttpError("Only the person who assigned this work can review it", 403);
    const allowed = action === "approve" ? ["SUBMITTED"] : ["SUBMITTED", "COMPLETED"];
    if (!allowed.includes(a.status)) throw new HttpError(`Cannot ${action} an assignment in ${a.status} status`, 409);
    if (a.attachment.refType === "JOBCARD") {
      const jc = await tx.jobcard.findUnique({ where: { id: a.attachment.refId }, select: { status: true } });
      if (jc?.status === "CANCELLED" || jc?.status === "COMPLETED") {
        throw new HttpError("Revert the job card before reviewing work on it", 409);
      }
    }

    const toStatus = action === "approve" ? "COMPLETED" : "REOPENED";
    const claim = await tx.assignment.updateMany({
      where: { id, assignedById: user.id, status: a.status },
      data: action === "approve"
        ? { status: toStatus, reviewedById: user.id, reviewedAt: new Date(), completedAt: new Date(), reworkReason: null }
        : {
            status: toStatus,
            reviewedById: user.id,
            reviewedAt: new Date(),
            submittedAt: null,
            completedAt: null,
            reworkReason: reason,
            revision: { increment: 1 },
          },
    });
    if (claim.count !== 1) throw new HttpError("Assignment changed before review; refresh and try again", 409);
    await tx.assignmentEvent.create({
      data: { assignmentId: id, actorId: user.id, action: action === "approve" ? "APPROVE" : "REWORK", fromStatus: a.status, toStatus, remarks: reason },
    });
    await audit(user.email, action.toUpperCase(), "Assignment", id, tx);

    // A child sent back for rework also makes its submitted/approved parent open.
    if (action === "rework") {
      let parentId = a.parentAssignmentId;
      while (parentId) {
        const parent = await tx.assignment.findUnique({ where: { id: parentId } });
        if (!parent) break;
        if (["SUBMITTED", "COMPLETED"].includes(parent.status)) {
          await tx.assignment.update({
            where: { id: parent.id },
            data: { status: "REOPENED", submittedAt: null, completedAt: null, reworkReason: `Child assignment #${id}: ${reason}` },
          });
          await tx.assignmentEvent.create({
            data: { assignmentId: parent.id, actorId: user.id, action: "REWORK", fromStatus: parent.status, toStatus: "REOPENED", remarks: `Child assignment #${id}: ${reason}` },
          });
        }
        parentId = parent.parentAssignmentId;
      }
    }
  });

  const a = await prisma.assignment.findUnique({ where: { id }, select: { assignedToId: true } });
  if (a) {
    await notifyUsers([a.assignedToId], {
      type: action === "approve" ? "ASSIGNMENT" : "APPROVAL",
      title: `Assignment #${id} ${action === "approve" ? "approved" : "returned for rework"}`,
      body: reason ?? "The reviewer approved your submission.",
      link: "/my-work",
    });
  }
  return ok({ id, status: action === "approve" ? "COMPLETED" : "REOPENED" });
}

/** Atomically delegate one incoming DH assignment to several department members. */
export async function createDepartmentTasks(
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  if (user.role !== "DEPARTMENT_HEAD") return bad("Only a Department Head can create multi-operator tasks", 403);
  const parentId = posInt(body.parentAssignmentId);
  if (!parentId) return bad("Choose the incoming Project Engineer assignment");
  const rawIds = Array.isArray(body.operatorIds) ? body.operatorIds : [];
  const operatorIds = [...new Set(rawIds.map(posInt).filter((id): id is number => Boolean(id)))];
  if (!operatorIds.length || operatorIds.length > 50 || operatorIds.length !== rawIds.length) {
    return bad("Choose between 1 and 50 valid, distinct operators");
  }
  if (operatorIds.length !== 1) {
    return bad("Delegate one operator per request; use separate disjoint page ranges for parallel work", 422);
  }

  let pages: number[] | null = null;
  if (body.pageNumbers !== undefined && body.pageNumbers !== null) {
    if (!Array.isArray(body.pageNumbers) || body.pageNumbers.length > 5000) return bad("Pages must be a list of up to 5,000 page numbers");
    if (body.pageNumbers.some((page) => !Number.isSafeInteger(Number(page)) || Number(page) < 1)) {
      return bad("Page numbers must be positive whole numbers");
    }
    pages = [...new Set(body.pageNumbers.map(Number))].sort((a, b) => a - b);
    if (!pages.length) pages = null;
  }

  const parent = await prisma.assignment.findUnique({ where: { id: parentId } });
  if (!parent || parent.assignedToId !== user.id) return bad("The source assignment does not belong to you", 403);
  if (!user.departmentId || parent.departmentId !== user.departmentId) return bad("The source assignment is outside your department", 403);
  if (["SUBMITTED", "COMPLETED", "CANCELLED"].includes(parent.status)) return bad("Return the source assignment to rework before delegating more tasks", 409);
  const allowedPages = parsePagesJson(parent.pageNumbers);
  if (allowedPages && (!pages || pages.some((page) => !allowedPages.includes(page)))) {
    return bad(`Choose only source pages: ${formatPageRanges(allowedPages)}`, 422);
  }
  const sourceAttachment = await prisma.attachment.findUnique({ where: { id: parent.attachmentId } });
  if (!sourceAttachment) return bad("Drawing not found", 404);
  await assertPagesWithinDocument(sourceAttachment, pages);
  const operators = await prisma.user.findMany({
    where: { id: { in: operatorIds }, isActive: true, departmentId: user.departmentId, role: { in: ["OPERATOR", "STAFF"] } },
    select: { id: true, name: true },
  });
  if (operators.length !== operatorIds.length) return bad("Every assignee must be an active Operator/Staff member in your department", 422);

  const instructions = typeof body.instructions === "string" ? body.instructions.trim() || null : null;
  const priority: Priority = prioritySchema.safeParse(body.priority).success ? body.priority as Priority : parent.priority;
  const dueDate = optionalDate(body.dueDate) ?? parent.dueDate;
  const created = await prisma.$transaction(async (tx) => {
    const fresh = await tx.assignment.findUnique({ where: { id: parentId } });
    if (!fresh || fresh.assignedToId !== user.id || ["SUBMITTED", "COMPLETED", "CANCELLED"].includes(fresh.status)) {
      throw new HttpError("The source assignment changed; refresh and try again", 409);
    }
    const rows = [];
    const ancestors = await ancestorChain(tx, parent.id);
    for (const operatorId of operatorIds) {
      const existing = await tx.assignment.findMany({
        where: { attachmentId: parent.attachmentId, status: { not: "CANCELLED" }, departmentId: user.departmentId },
        select: {
          id: true, pageNumbers: true, parentAssignmentId: true, departmentId: true,
          assignedTo: { select: { name: true, role: true } }, department: { select: { name: true } },
        },
      });
      const overlap = existing.filter((row) => isLeafAssignment(row, ancestors)).find((row) => pagesOverlap(parsePagesJson(row.pageNumbers), pages));
      if (overlap) throw new HttpError(overlapMessage(overlap, pages), 409);
      const row = await tx.assignment.create({
        data: {
          attachmentId: parent.attachmentId,
          parentAssignmentId: parent.id,
          assignedById: user.id,
          assignedToId: operatorId,
          departmentId: user.departmentId,
          pageNumbers: pages ? JSON.stringify(pages) : null,
          instructions,
          priority,
          dueDate,
          status: "ASSIGNED",
        },
      });
      await tx.assignmentEvent.create({ data: { assignmentId: row.id, actorId: user.id, action: "ASSIGN", toStatus: "ASSIGNED", remarks: instructions } });
      await audit(user.email, "ASSIGN_MANY", "Assignment", row.id, tx);
      rows.push(row);
    }
    if (fresh.status === "ASSIGNED") await tx.assignment.update({ where: { id: parent.id }, data: { status: "IN_PROGRESS", startedAt: fresh.startedAt ?? new Date() } });
    return rows;
  });

  await notifyUsers(operatorIds, {
    type: "ASSIGNMENT",
    title: "New department drawing task",
    body: `${instructions ?? "Open My Work for instructions."}${pages ? ` Pages ${formatPageRanges(pages)}.` : " Entire PDF."}`,
    link: "/my-work",
  });
  return ok({ ids: created.map((row) => row.id), count: created.length }, 201);
}

/**
 * A progress note on a drawing assignment (e.g. a start note, a measurement or a
 * question for the reviewer). Recorded as an AssignmentEvent so it shows in the
 * assignment history and the jobcard activity timeline.
 */
export async function addAssignmentNote(
  user: SessionUser,
  id: number,
  body: Record<string, unknown>,
): Promise<Response> {
  const text = optionalStr(body.note ?? body.remarks ?? body.body);
  if (!text) return bad("Write the note first", 422);
  if (text.length > 2000) return bad("Notes are limited to 2,000 characters", 422);
  const a = await prisma.assignment.findUnique({
    where: { id },
    include: { attachment: { select: { refType: true, refId: true, filename: true } } },
  });
  if (!a) return bad("Assignment not found", 404);
  const chain = await ancestorChain(prisma, a.parentAssignmentId);
  const chainUsers = chain.size
    ? await prisma.assignment.findMany({ where: { id: { in: [...chain] } }, select: { assignedToId: true, assignedById: true } })
    : [];
  const jc = a.attachment.refType === "JOBCARD"
    ? await prisma.jobcard.findUnique({ where: { id: a.attachment.refId }, select: { status: true, projectEngineerId: true } })
    : null;
  const allowed = user.role === "ADMIN" || user.role === "MANAGER"
    || a.assignedToId === user.id || a.assignedById === user.id
    || chainUsers.some((row) => row.assignedToId === user.id || row.assignedById === user.id)
    || (jc?.projectEngineerId ?? null) === user.id;
  if (!allowed) return bad("Only people on this assignment chain can add notes to it", 403);
  if (jc?.status === "CANCELLED") return bad("This jobcard is cancelled", 409);
  await prisma.assignmentEvent.create({
    data: { assignmentId: id, actorId: user.id, action: "NOTE", fromStatus: a.status, toStatus: a.status, remarks: text },
  });
  await audit(user.email, "NOTE", "Assignment", id);
  const recipients = [a.assignedToId, a.assignedById].filter((uid) => uid !== user.id);
  await notifyUsers(recipients, {
    type: "INFO",
    title: `Note on ${a.attachment.filename} (${pageChip(parsePagesJson(a.pageNumbers))})`,
    body: text.slice(0, 240),
    link: a.attachment.refType === "JOBCARD" ? `/jobcards/${a.attachment.refId}` : "/my-work",
  });
  return ok({ id }, 201);
}

export type PickerHold = {
  assignmentId: number;
  departmentId: number | null;
  pages: number[] | null;
  holder: string;
  holderRole: string;
  status: string;
  parentAssignmentId: number | null;
};

export type PickerUser = { id: number; name: string; role: string; departmentId: number | null; isHead: boolean };

export type PickerSource = { id: number; pages: number[] | null; status: string; from: string; departmentId: number | null; chain: number[] };

/** Rows the page picker needs to lock pages exactly like the server's overlap rule. */
export async function pickerHolds(attachmentId: number): Promise<(PickerHold & { assignedToId: number; assignedById: number })[]> {
  const rows = await prisma.assignment.findMany({
    where: { attachmentId, status: { not: "CANCELLED" } },
    orderBy: { id: "asc" },
    select: {
      id: true, departmentId: true, pageNumbers: true, status: true, parentAssignmentId: true, assignedToId: true, assignedById: true,
      assignedTo: { select: { name: true, role: true } },
    },
  });
  return rows.map((row) => ({
    assignmentId: row.id,
    departmentId: row.departmentId,
    pages: parsePagesJson(row.pageNumbers),
    holder: row.assignedTo.name,
    holderRole: row.assignedTo.role,
    status: row.status,
    parentAssignmentId: row.parentAssignmentId,
    assignedToId: row.assignedToId,
    assignedById: row.assignedById,
  }));
}

/** The caller's own open incoming assignments on a drawing (delegation sources), with their ancestor chains. */
export async function pickerSources(user: SessionUser, attachmentId: number): Promise<PickerSource[]> {
  const rows = await prisma.assignment.findMany({
    where: { attachmentId, assignedToId: user.id, status: { notIn: ["SUBMITTED", "COMPLETED", "CANCELLED"] } },
    orderBy: { id: "asc" },
    select: { id: true, pageNumbers: true, status: true, departmentId: true, parentAssignmentId: true, assignedBy: { select: { name: true } } },
  });
  const out: PickerSource[] = [];
  for (const row of rows) {
    const chain = await ancestorChain(prisma, row.id);
    out.push({ id: row.id, pages: parsePagesJson(row.pageNumbers), status: row.status, from: row.assignedBy.name, departmentId: row.departmentId, chain: [...chain] });
  }
  return out;
}

/** Users the caller may hand this drawing to, mirroring createAssignment's role rules. */
export async function pickerEligibleUsers(user: SessionUser, delegating: boolean): Promise<PickerUser[]> {
  let where: Prisma.UserWhereInput;
  if (user.role === "ADMIN" || user.role === "MANAGER") {
    where = { isActive: true, id: { not: user.id }, role: { notIn: ["ADMIN", "MANAGER", "VENDOR"] } };
  } else if (user.role === "PROJECT_ENGINEER") {
    where = { isActive: true, id: { not: user.id }, role: "DEPARTMENT_HEAD", departmentId: { not: null } };
  } else if (user.role === "DEPARTMENT_HEAD" && delegating) {
    const me = await prisma.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
    if (!me?.departmentId) return [];
    where = { isActive: true, id: { not: user.id }, role: { in: ["OPERATOR", "STAFF"] }, departmentId: me.departmentId };
  } else {
    return [];
  }
  const users = await prisma.user.findMany({
    where,
    orderBy: [{ role: "asc" }, { name: "asc" }],
    select: { id: true, name: true, role: true, departmentId: true, department: { select: { headUserId: true } } },
  });
  return users
    .map((row) => ({
      id: row.id, name: row.name, role: row.role, departmentId: row.departmentId,
      isHead: row.role === "DEPARTMENT_HEAD" || row.department?.headUserId === row.id,
    }))
    // Department heads first inside each department, then operators, then the rest.
    .sort((a, b) => Number(b.isHead) - Number(a.isHead) || a.name.localeCompare(b.name));
}
