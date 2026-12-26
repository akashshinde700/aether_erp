import type { Prisma } from "@prisma/client";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { prisma, type DbClient } from "./db";
import { getFreshSessionUser, isHsnApprover, SESSION_COOKIE, type SessionUser } from "./auth";
import { can } from "./permissions";
import { bad } from "./api";

/** True for roles whose visibility into jobcards and linked production is row-scoped. */
export function isJobcardScopedRole(role: string): boolean {
  return role === "OPERATOR" || role === "PROJECT_ENGINEER" || role === "DEPARTMENT_HEAD";
}

export async function hasAssignmentAccess(
  userId: number,
  jobcardId: number,
  db: DbClient = prisma,
): Promise<boolean> {
  const c = await db.assignment.count({
    where: {
      assignedToId: userId,
      status: { not: "CANCELLED" },
      attachment: { refType: "JOBCARD", refId: jobcardId },
    },
  });
  return c > 0;
}

/** Row-scoping filter on `Jobcard` matching the caller's role (shared by API and RSC pages). */
export async function jobcardWhereForUser(
  user: SessionUser,
  db: DbClient = prisma,
): Promise<Prisma.JobcardWhereInput> {
  if (user.role === "OPERATOR") {
    const asg = await db.assignment.findMany({
      where: { assignedToId: user.id, status: { not: "CANCELLED" }, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a) => a.attachment.refId))];
    return {
      OR: [{ assignedOperatorId: user.id }, ...(ids.length ? [{ id: { in: ids } }] : [])],
    };
  }
  if (user.role === "PROJECT_ENGINEER") {
    const asg = await db.assignment.findMany({
      where: { assignedToId: user.id, status: { not: "CANCELLED" }, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a) => a.attachment.refId))];
    return {
      OR: [
        { projectEngineerId: user.id },
        { assignedOperatorId: user.id },
        ...(ids.length ? [{ id: { in: ids } }] : []),
      ],
    };
  }
  if (user.role === "DEPARTMENT_HEAD") {
    const deptId =
      user.departmentId !== undefined
        ? user.departmentId
        : (await db.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId ?? null;
    if (!deptId) return { id: -1 };
    const asg = await db.assignment.findMany({
      where: { departmentId: deptId, status: { not: "CANCELLED" }, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a) => a.attachment.refId))];
    // A head sees a card when their department holds a live drawing assignment on it, or when one
    // of its operations is routed to the department (the operation can only be booked from the card).
    return {
      OR: [
        ...(ids.length ? [{ id: { in: ids } }] : []),
        { operations: { some: departmentOperationWhere(deptId) } },
      ],
    };
  }
  return {};
}

/** Operations that put a jobcard in a department's read scope: routed to it and not skipped. */
export function departmentOperationWhere(departmentId: number): Prisma.JobcardOperationWhereInput {
  return { departmentId, status: { not: "SKIPPED" } };
}

/**
 * The jobcards among `ids` the user can open (/jobcards/<id> enforces the same rule through
 * jobcardAccessError), so a board links only those and shows the rest as plain text.
 */
export async function openableJobcardIds(user: SessionUser, ids: number[], db: DbClient = prisma): Promise<number[]> {
  const unique = [...new Set(ids)];
  if (!unique.length || !can(user.role, "jobcards", "read")) return [];
  const rows = await db.jobcard.findMany({
    where: { AND: [await jobcardWhereForUser(user, db), { id: { in: unique } }] },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

export async function jobcardAccessError(
  user: SessionUser,
  jc: { id: number; assignedOperatorId: number | null; projectEngineerId: number | null },
  db: DbClient = prisma,
): Promise<Response | null> {
  // This helper is also called outside the central route map (notably attachments).
  // Fail closed for VENDOR, unknown roles and any role without jobcard read access.
  if (!can(user.role, "jobcards", "read")) {
    return bad("Your role cannot access this jobcard", 403);
  }
  if (user.role === "OPERATOR") {
    if (jc.assignedOperatorId === user.id) return null;
    if (await hasAssignmentAccess(user.id, jc.id, db)) return null;
    return bad("This project is not assigned to you", 403);
  }
  if (user.role === "PROJECT_ENGINEER") {
    if (jc.assignedOperatorId === user.id || jc.projectEngineerId === user.id) return null;
    if (await hasAssignmentAccess(user.id, jc.id, db)) return null;
    return bad("This project is not assigned to you", 403);
  }
  if (user.role === "DEPARTMENT_HEAD") {
    const deptId =
      user.departmentId !== undefined
        ? user.departmentId
        : (await db.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId ?? null;
    if (!deptId) return bad("Your account is not assigned to a department", 403);
    const count = await db.assignment.count({
      where: { departmentId: deptId, status: { not: "CANCELLED" }, attachment: { refType: "JOBCARD", refId: jc.id } },
    });
    if (count) return null;
    const routed = await db.jobcardOperation.count({ where: { jobcardId: jc.id, ...departmentOperationWhere(deptId) } });
    if (!routed) return bad("This project has no drawing assignment in your department and no operation routed to it", 403);
  }
  return null;
}

/**
 * Write gate for a single jobcard (status changes, completion, drawing upload/delete,
 * drawing hand-off). Read scope (`jobcardAccessError`) is wider: a Department Head,
 * operator or an assigned (non-owner) Project Engineer may see the card but must
 * not change it. Only Admin, Manager, Staff and the owning Project Engineer may.
 */
export function jobcardWriteAccessError(
  user: SessionUser,
  jc: { projectEngineerId: number | null },
): Response | null {
  if (user.role === "ADMIN" || user.role === "MANAGER" || user.role === "STAFF") return null;
  if (user.role === "PROJECT_ENGINEER") {
    return jc.projectEngineerId === user.id
      ? null
      : bad("Only the project's own Project Engineer can change this jobcard", 403);
  }
  return bad("Your role cannot change this jobcard", 403);
}

export async function departmentAttachmentAccessError(
  user: SessionUser,
  attachmentId: number,
  db: DbClient = prisma,
): Promise<Response | null> {
  if (user.role !== "DEPARTMENT_HEAD") return null;
  const deptId =
    user.departmentId !== undefined
      ? user.departmentId
      : (await db.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId ?? null;
  if (!deptId) return bad("Your account is not assigned to a department", 403);
  const count = await db.assignment.count({ where: { attachmentId, departmentId: deptId, status: { not: "CANCELLED" } } });
  return count ? null : bad("This drawing is not assigned to your department", 403);
}

/**
 * Restrict an OPERATOR who is not the jobcard's overall `assignedOperatorId`
 * to only the specific drawing attachment(s) assigned directly to them.
 */
export async function operatorAttachmentAccessError(
  user: SessionUser,
  attachmentId: number,
  jobcard: { assignedOperatorId: number | null },
  db: DbClient = prisma,
): Promise<Response | null> {
  if (user.role !== "OPERATOR" || jobcard.assignedOperatorId === user.id) return null;
  const count = await db.assignment.count({ where: { attachmentId, assignedToId: user.id, status: { not: "CANCELLED" } } });
  return count ? null : bad("This drawing is not assigned to you", 403);
}

/** Row-scoping filter on `ProductionBatch` matching `jobcardWhereForUser` for scoped roles. */
export async function productionBatchWhereForUser(
  user: SessionUser,
  db: DbClient = prisma,
): Promise<Prisma.ProductionBatchWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  const jcWhere = await jobcardWhereForUser(user, db);
  return { jobcard: { is: jcWhere } };
}

/** Enforce row-level access on a single `ProductionBatch` for scoped roles. */
export async function productionBatchAccessError(
  user: SessionUser,
  batch: { jobcardId: number | null; jobcard?: { id: number; assignedOperatorId: number | null; projectEngineerId: number | null } | null },
  db: DbClient = prisma,
): Promise<Response | null> {
  if (!isJobcardScopedRole(user.role)) return null;
  if (!batch.jobcardId) {
    return bad("This production batch is not linked to a project assigned to you", 403);
  }
  const jc =
    batch.jobcard !== undefined
      ? batch.jobcard
      : await db.jobcard.findUnique({
          where: { id: batch.jobcardId },
          select: { id: true, assignedOperatorId: true, projectEngineerId: true },
        });
  if (!jc) return bad("This production batch is not linked to an accessible project", 403);
  return jobcardAccessError(user, jc, db);
}

/** Restrict assignment analytics to work assigned to/by the user or their department. */
export async function assignmentWhereForUser(
  user: SessionUser,
  db: DbClient = prisma,
): Promise<Prisma.AssignmentWhereInput> {
  if (user.role === "OPERATOR" || user.role === "PROJECT_ENGINEER") {
    return { OR: [{ assignedToId: user.id }, { assignedById: user.id }] };
  }
  if (user.role === "DEPARTMENT_HEAD") {
    const deptId = user.departmentId !== undefined
      ? user.departmentId
      : (await db.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId ?? null;
    return deptId ? { departmentId: deptId } : { id: -1 };
  }
  return {};
}

/** Issue slips inherit the row scope of their linked Jobcard. */
export async function issueSlipWhereForUser(
  user: SessionUser,
  db: DbClient = prisma,
): Promise<Prisma.IssueSlipWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  const jobcardScope = await jobcardWhereForUser(user, db);
  return { jobcard: { is: jobcardScope } };
}

/**
 * Customer-material ledger rows inherit the scope of the jobcard they are linked to
 * directly, as that jobcard's inward movement, or through a jobwork transaction.
 * Unlinked (legacy) rows are visible only to unscoped roles.
 */
export async function customerMaterialWhereForUser(
  user: SessionUser,
  db: DbClient = prisma,
): Promise<Prisma.CustomerMaterialMovementWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  const scope = await jobcardWhereForUser(user, db);
  return {
    OR: [
      { jobcard: { is: scope } },
      { jobcardsAsInward: { some: scope } },
      { transaction: { is: { jobcards: { some: scope } } } },
    ],
  };
}

/** Jobwork transactions visible to a jobcard-scoped role (same rule as listJobworkTransactions). */
export async function jobworkTransactionWhereForUser(
  user: SessionUser,
  db: DbClient = prisma,
): Promise<Prisma.JobworkTransactionWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  return { jobcards: { some: await jobcardWhereForUser(user, db) } };
}

/** DB-fresh HSN approver check (also rejects deactivated accounts). */
export async function hsnApproverGate(userId: number, db: DbClient = prisma): Promise<boolean> {
  const u = await db.user.findUnique({
    where: { id: userId },
    select: { role: true, canApproveHsn: true, isActive: true },
  });
  return isHsnApprover(u ?? { role: "none", isActive: false });
}

/** Ids of every active user who may approve HSN codes (Admin + granted users). */
export async function hsnApproverIds(db: DbClient = prisma): Promise<number[]> {
  const us = await db.user.findMany({
    where: { isActive: true, OR: [{ role: "ADMIN" }, { canApproveHsn: true }] },
    select: { id: true },
  });
  return us.map((u) => u.id);
}

/** Redirect to `/login?expired=1` when a session cookie was present so proxy clears it and breaks redirect loops. */
export async function redirectToLogin(): Promise<never> {
  const store = await cookies();
  const hasCookie = Boolean(store.get(SESSION_COOKIE)?.value);
  redirect(hasCookie ? "/login?expired=1" : "/login");
}

/**
 * Server Component guard: verifies an active DB user and RBAC access,
 * redirecting unauthenticated users to `/login` (clearing stale cookies)
 * and unauthorized users to `/home`.
 */
export async function requirePageAccess(
  module?: string,
  action: "read" | "write" = "read",
): Promise<SessionUser> {
  const user = await getFreshSessionUser();
  if (!user) return redirectToLogin();
  if (module && !can(user.role, module, action)) redirect("/home");
  return user;
}
