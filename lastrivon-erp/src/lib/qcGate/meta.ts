/**
 * Client-safe QC gate helpers (no Prisma, no server imports): the gate-check rule, the derived QC
 * status and the GRN line QC states, so "use client" components and server pages word them the same.
 */

/** A "gate QC" is auto-created or has a stage; legacy manual QCs never are. */
export function isGateCheck(qc: { autoCreated?: boolean | null; stage?: string | null }): boolean {
  return qc.autoCreated === true || Boolean(qc.stage);
}

export type QcDerivedStatus =
  | "PENDING"
  | "UNDER_INSPECTION"
  | "APPROVED"
  | "REJECTED"
  | "REWORK_REQUIRED"
  | "DISPOSITION_PENDING";

export const QC_DERIVED_LABELS: Record<QcDerivedStatus, string> = {
  PENDING: "Pending",
  UNDER_INSPECTION: "Under inspection",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  REWORK_REQUIRED: "Rework required",
  DISPOSITION_PENDING: "Disposition pending",
};

/**
 * Pending = PENDING without inspectionStartedAt; Under inspection = PENDING with it; Approved = PASS;
 * Rejected = FAIL; Rework required = FAIL + REWORK; Disposition pending = a decided gate QC whose
 * disposition is not posted yet (legacy QCs have no disposition step).
 */
export function qcDerivedStatus(qc: {
  result: string;
  inspectionStartedAt?: Date | string | null;
  dispositionPostedAt?: Date | string | null;
  rejectDisposition?: string | null;
  autoCreated?: boolean | null;
  stage?: string | null;
}): QcDerivedStatus {
  if (qc.result === "PENDING") return qc.inspectionStartedAt ? "UNDER_INSPECTION" : "PENDING";
  if (isGateCheck(qc) && !qc.dispositionPostedAt) return "DISPOSITION_PENDING";
  if (qc.result === "PASS") return "APPROVED";
  return qc.rejectDisposition === "REWORK" ? "REWORK_REQUIRED" : "REJECTED";
}

/** QC state of one GRN line for acceptance. */
export type GrnLineQcState = "NOT_REQUIRED" | "MISSING" | "PENDING" | "UNDER_INSPECTION" | "PASS" | "FAIL";

export const GRN_LINE_QC_LABELS: Record<GrnLineQcState, string> = {
  NOT_REQUIRED: "No QC needed",
  MISSING: "QC not raised",
  PENDING: "Waiting for QC",
  UNDER_INSPECTION: "Under inspection",
  PASS: "QC passed",
  FAIL: "QC failed",
};

/** Badge status key (statusTone) for a GRN line QC state. */
export const GRN_LINE_QC_TONE: Record<GrnLineQcState, string> = {
  NOT_REQUIRED: "DRAFT",
  MISSING: "QC_PENDING",
  PENDING: "QC_PENDING",
  UNDER_INSPECTION: "UNDER_INSPECTION",
  PASS: "PASS",
  FAIL: "FAIL",
};

/** True when the line may be accepted now (no QC needed, or a decided QC). */
export function grnLineReady(state: GrnLineQcState): boolean {
  return state === "NOT_REQUIRED" || state === "PASS" || state === "FAIL";
}
