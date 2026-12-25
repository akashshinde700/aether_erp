import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, optionalStr, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { hasGrant } from "@/lib/grants";
import {
  jobcardAccessError,
  jobcardWhereForUser,
  productionBatchAccessError,
  productionBatchWhereForUser,
} from "@/lib/scoping";

export type QualitySourceType = "GRN" | "JOBCARD" | "PRODUCTION";
export type QualitySourceLink = {
  refType: QualitySourceType;
  refNo: string;
  jobcardId: number | null;
  grnId: number | null;
  productionBatchId: number | null;
};

const INTERNAL_ROLES = ["ADMIN", "MANAGER", "STAFF"];
/** Roles that can hold the QC_SIGNOFF grant through a UserGrant row (ADMIN / MANAGER are internal anyway). */
const SIGNOFF_GRANTABLE = ["STAFF", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"];

async function throwDenied(denied: Response | null): Promise<void> {
  if (!denied) return;
  const body = await denied.json().catch(() => ({})) as { error?: string };
  throw new HttpError(body.error ?? "You cannot access this quality source", denied.status);
}

/**
 * Round 3: a QC_SIGNOFF holder (the QC Manager persona) decides checks of every source, so the
 * jobcard / department row scoping does not apply to them. DB-fresh (hasGrant re-reads the user and
 * the grant); only asked for roles that can hold the grant through a UserGrant row.
 */
async function holdsSignoff(user: SessionUser, db: DbClient): Promise<boolean> {
  if (!SIGNOFF_GRANTABLE.includes(user.role)) return false;
  return hasGrant(user, "QC_SIGNOFF", db);
}

/** A row-scope denial, unless the user holds QC_SIGNOFF. */
async function throwDeniedUnlessSignoff(user: SessionUser, denied: Response | null, db: DbClient): Promise<void> {
  if (!denied) return;
  if (await holdsSignoff(user, db)) return;
  await throwDenied(denied);
}

/** Resolve both new typed IDs and legacy refType/refNo payloads to one source. */
export async function resolveQualitySource(
  db: DbClient,
  user: SessionUser,
  input: Record<string, unknown>,
  mode: "read" | "write" = "write",
): Promise<QualitySourceLink> {
  if (!can(user.role, "quality", mode)) throw new HttpError("Your role cannot access quality checks", 403);
  const requestedType = optionalStr(input.refType)?.toUpperCase();
  const jobcardId = posInt(input.jobcardId);
  const grnId = posInt(input.grnId);
  const productionBatchId = posInt(input.productionBatchId);
  const refType = (requestedType ?? (jobcardId ? "JOBCARD" : grnId ? "GRN" : productionBatchId ? "PRODUCTION" : "JOBCARD")) as QualitySourceType;
  if (!["GRN", "JOBCARD", "PRODUCTION"].includes(refType)) throw new HttpError("Quality source must be GRN, JOBCARD or PRODUCTION", 422);
  if ((refType === "JOBCARD" && (grnId || productionBatchId))
    || (refType === "GRN" && (jobcardId || productionBatchId))
    || (refType === "PRODUCTION" && (jobcardId || grnId))) {
    throw new HttpError("Quality source type and typed source ID do not match", 422);
  }
  const refNo = optionalStr(input.refNo);

  if (refType === "JOBCARD") {
    if (!jobcardId && !refNo) throw new HttpError("Select a Jobcard or enter its document number", 422);
    const source = await db.jobcard.findFirst({
      where: jobcardId ? { id: jobcardId } : { number: refNo ?? "" },
      select: { id: true, number: true, assignedOperatorId: true, projectEngineerId: true },
    });
    if (!source) throw new HttpError("Jobcard quality source not found", 404);
    if (refNo && source.number !== refNo) throw new HttpError("Quality source number does not match the selected Jobcard", 422);
    await throwDeniedUnlessSignoff(user, await jobcardAccessError(user, source, db), db);
    return { refType, refNo: source.number, jobcardId: source.id, grnId: null, productionBatchId: null };
  }

  if (refType === "PRODUCTION") {
    if (!productionBatchId && !refNo) throw new HttpError("Select a production batch or enter its document number", 422);
    const source = await db.productionBatch.findFirst({
      where: productionBatchId ? { id: productionBatchId } : { number: refNo ?? "" },
      include: { jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } } },
    });
    if (!source) throw new HttpError("Production quality source not found", 404);
    if (refNo && source.number !== refNo) throw new HttpError("Quality source number does not match the selected production batch", 422);
    await throwDeniedUnlessSignoff(user, await productionBatchAccessError(user, source, db), db);
    return { refType, refNo: source.number, jobcardId: null, grnId: null, productionBatchId: source.id };
  }

  if (!grnId && !refNo) throw new HttpError("Select a GRN or enter its document number", 422);
  const source = await db.gRN.findFirst({
    where: grnId ? { id: grnId } : { number: refNo ?? "" },
    include: { vendorWorkOrder: { include: { jobcard: { select: { id: true, number: true, assignedOperatorId: true, projectEngineerId: true } } } } },
  });
  if (!source) throw new HttpError("GRN quality source not found", 404);
  if (refNo && source.number !== refNo) throw new HttpError("Quality source number does not match the selected GRN", 422);
  const linkedJobcard = source.vendorWorkOrder?.jobcard;
  if (linkedJobcard) {
    await throwDeniedUnlessSignoff(user, await jobcardAccessError(user, linkedJobcard, db), db);
  } else if (!INTERNAL_ROLES.includes(user.role) && !(await holdsSignoff(user, db))) {
    // A PO-only GRN has no jobcard row to scope an operator/PE/department user (a QC_SIGNOFF holder decides it anyway).
    throw new HttpError("This GRN is not linked to an accessible Jobcard", 403);
  }
  return { refType, refNo: source.number, jobcardId: linkedJobcard?.id ?? null, grnId: source.id, productionBatchId: null };
}

/** List predicate for QC; legacy untyped rows are visible to internal staff only. */
export async function qualityWhereForUser(user: SessionUser, db: DbClient = prisma): Promise<Prisma.QualityCheckWhereInput> {
  if (INTERNAL_ROLES.includes(user.role)) return {};
  if (!["OPERATOR", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role) || !can(user.role, "quality", "read")) return { id: -1 };
  if (await holdsSignoff(user, db)) return {};
  const jobcardScope = await jobcardWhereForUser(user, db);
  const productionScope = await productionBatchWhereForUser(user, db);
  return {
    OR: [
      { jobcard: { is: jobcardScope } },
      { productionBatch: { is: productionScope } },
      { grn: { is: { vendorWorkOrder: { is: { jobcard: { is: jobcardScope } } } } } },
    ],
  };
}

/**
 * Row access to a quality check, or null when allowed.
 * - Only the typed id that matches qc.refType is passed on (GRN → grnId, PRODUCTION →
 *   productionBatchId, JOBCARD → jobcardId): a vendor work-order GRN check also stores the jobcard id,
 *   and passing both made resolveQualitySource answer 422 "type and typed source ID do not match"
 *   for every role. resolveQualitySource re-derives the GRN's jobcard, so the row rule is unchanged.
 * - Pre-dispatch checks (refType DISPATCH, round 3) are visible to internal staff and QC_SIGNOFF holders.
 * - QC_SIGNOFF holders bypass the jobcard / department scoping (see resolveQualitySource).
 */
export async function qualityAccessError(
  user: SessionUser,
  qc: { refType: string; refNo: string; jobcardId?: number | null; grnId?: number | null; productionBatchId?: number | null },
  db: DbClient = prisma,
): Promise<Response | null> {
  try {
    const refType = String(qc.refType ?? "").toUpperCase();
    if (refType === "DISPATCH") {
      if (!can(user.role, "quality", "read")) throw new HttpError("Your role cannot access quality checks", 403);
      if (!INTERNAL_ROLES.includes(user.role) && !(await holdsSignoff(user, db))) {
        throw new HttpError("Pre-dispatch checks are handled by stores, dispatch and QC sign-off users", 403);
      }
      return null;
    }
    const link = refType === "GRN"
      ? { refType: qc.refType, refNo: qc.refNo, grnId: qc.grnId ?? null }
      : refType === "PRODUCTION"
        ? { refType: qc.refType, refNo: qc.refNo, productionBatchId: qc.productionBatchId ?? null }
        : refType === "JOBCARD"
          ? { refType: qc.refType, refNo: qc.refNo, jobcardId: qc.jobcardId ?? null }
          : { refType: qc.refType, refNo: qc.refNo, jobcardId: qc.jobcardId, grnId: qc.grnId, productionBatchId: qc.productionBatchId };
    await resolveQualitySource(db, user, link, "read");
    return null;
  } catch (error) {
    if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
