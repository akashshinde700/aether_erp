import type { Prisma } from "@prisma/client";
import { redirect } from "next/navigation";
import { prisma, type DbClient } from "./db";
import { getFreshSessionUser, isHsnApprover, type SessionUser } from "./auth";
import { can } from "./permissions";
import { bad } from "./api";

export async function hasAssignmentAccess(
  userId: number,
  jobcardId: number,
  db: DbClient = prisma,
): Promise<boolean> {
  const c = await db.assignment.count({
    where: { assignedToId: userId, attachment: { refType: "JOBCARD", refId: jobcardId } },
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
      where: { assignedToId: user.id, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a) => a.attachment.refId))];
    return {
      OR: [{ assignedOperatorId: user.id }, ...(ids.length ? [{ id: { in: ids } }] : [])],
    };
  }
  if (user.role === "PROJECT_ENGINEER") {
    const asg = await db.assignment.findMany({
      where: { assignedToId: user.id, attachment: { refType: "JOBCARD" } },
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
      where: { departmentId: deptId, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a) => a.attachment.refId))];
    return { id: { in: ids.length ? ids : [-1] } };
  }
  return {};
}

export async function jobcardAccessError(
  user: SessionUser,
  jc: { id: number; assignedOperatorId: number | null; projectEngineerId: number | null },
  db: DbClient = prisma,
): Promise<Response | null> {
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
      where: { departmentId: deptId, attachment: { refType: "JOBCARD", refId: jc.id } },
    });
    if (!count) return bad("This project has no drawing assignment in your department", 403);
  }
  return null;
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
  const count = await db.assignment.count({ where: { attachmentId, departmentId: deptId } });
  return count ? null : bad("This drawing is not assigned to your department", 403);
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

/**
 * Server Component guard: verifies an active DB user and RBAC access,
 * redirecting unauthenticated users to `/login` and unauthorized users to `/home`.
 */
export async function requirePageAccess(
  module?: string,
  action: "read" | "write" = "read",
): Promise<SessionUser> {
  const user = await getFreshSessionUser();
  if (!user) redirect("/login");
  if (module && !can(user.role, module, action)) redirect("/home");
  return user;
}
