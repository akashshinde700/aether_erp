import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, optionalStr, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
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

async function throwDenied(denied: Response | null): Promise<void> {
  if (!denied) return;
  const body = await denied.json().catch(() => ({})) as { error?: string };
  throw new HttpError(body.error ?? "You cannot access this quality source", denied.status);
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
    await throwDenied(await jobcardAccessError(user, source, db));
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
    await throwDenied(await productionBatchAccessError(user, source, db));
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
    await throwDenied(await jobcardAccessError(user, linkedJobcard, db));
  } else if (!["ADMIN", "MANAGER", "STAFF"].includes(user.role)) {
    // A PO-only GRN has no jobcard row to scope an operator/PE/department user.
    throw new HttpError("This GRN is not linked to an accessible Jobcard", 403);
  }
  return { refType, refNo: source.number, jobcardId: linkedJobcard?.id ?? null, grnId: source.id, productionBatchId: null };
}

/** List predicate for QC; legacy untyped rows are visible to internal staff only. */
export async function qualityWhereForUser(user: SessionUser, db: DbClient = prisma): Promise<Prisma.QualityCheckWhereInput> {
  if (["ADMIN", "MANAGER", "STAFF"].includes(user.role)) return {};
  if (!["OPERATOR", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role) || !can(user.role, "quality", "read")) return { id: -1 };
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

export async function qualityAccessError(
  user: SessionUser,
  qc: { refType: string; refNo: string; jobcardId?: number | null; grnId?: number | null; productionBatchId?: number | null },
  db: DbClient = prisma,
): Promise<Response | null> {
  try {
    await resolveQualitySource(db, user, {
      refType: qc.refType,
      refNo: qc.refNo,
      jobcardId: qc.jobcardId,
      grnId: qc.grnId,
      productionBatchId: qc.productionBatchId,
    }, "read");
    return null;
  } catch (error) {
    if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
