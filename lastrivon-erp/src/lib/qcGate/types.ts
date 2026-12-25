/**
 * Shared types of the round-3 QC gate (see the contract at the top of src/lib/qcGate.ts).
 *
 * Kept in their own module so the disposition branch files (./grn, ./operation, ./production,
 * ./dispatch) and ../qcGate.ts import the same shapes without a runtime import cycle: the branch
 * files must import from here (type-only) and never from ../qcGate.
 */
import type { NcrDisposition, Prisma } from "@prisma/client";
import type { SessionUser } from "../auth";

/** The interactive transaction every disposition runs in. */
export type QcTx = Prisma.TransactionClient;

/** Columns of a quality check that the gate and every disposition branch read. */
export const QC_GATE_SELECT = {
  id: true,
  number: true,
  date: true,
  refType: true,
  refNo: true,
  stage: true,
  result: true,
  autoCreated: true,
  templateId: true,
  grnId: true,
  grnLineId: true,
  jobcardId: true,
  productionBatchId: true,
  operationId: true,
  dispatchId: true,
  inspectedQty: true,
  acceptedQty: true,
  rejectedQty: true,
  rejectDisposition: true,
  reworkQty: true,
  scrapQty: true,
  remarks: true,
  inspector: true,
  inspectorId: true,
  decidedById: true,
  decidedAt: true,
  inspectionStartedAt: true,
  dispositionPostedAt: true,
} as const satisfies Prisma.QualityCheckSelect;

export type QcGateRow = Prisma.QualityCheckGetPayload<{ select: typeof QC_GATE_SELECT }>;

/** The source a gate QC inspects, which picks its disposition branch. */
export type QcSourceBranch = "GRN" | "OPERATION" | "PRODUCTION" | "DISPATCH";

/**
 * The decided quantities handed to a branch (numbers, rounded to 3 decimals).
 * - `accepted` / `rejected`: QualityCheck.acceptedQty / rejectedQty; when a legacy row left them
 *   empty, PASS means "all inspected accepted" and FAIL "all inspected rejected".
 * - `rework` / `scrap`: the split of the rejected quantity (QualityCheck.reworkQty / scrapQty; 0 when
 *   not split).
 * - `disposition`: QualityCheck.rejectDisposition (null when no rejected quantity or not decided yet).
 */
export type QcDecidedQuantities = {
  inspected: number | null;
  accepted: number;
  rejected: number;
  rework: number;
  scrap: number;
  disposition: NcrDisposition | null;
};

/** What postQcDisposition() hands to a branch: the open transaction, the claimed QC row, the actor. */
export type QcBranchInput = {
  tx: QcTx;
  /** The row as it is after the claim (dispositionPostedAt already stamped). */
  qc: QcGateRow;
  user: SessionUser;
  qty: QcDecidedQuantities;
};

/** The branch posted (or had nothing to post). Everything here is written to the audit details. */
export type QcBranchPosted = {
  pending?: false;
  /** Short human-readable notes ("Lot L-1 released", "8 moved to WH-FG"). */
  notes?: string[];
  lotsReleased?: string[];
  details?: Record<string, unknown>;
};

/**
 * The branch cannot post yet (e.g. a rejected quantity still needs its rework / scrap split):
 * postQcDisposition() clears dispositionPostedAt again so the QC shows "disposition pending" and a
 * later call retries.
 */
export type QcBranchPending = { pending: true; reason: string };

export type QcBranchResult = QcBranchPosted | QcBranchPending;

/** One source branch. It runs inside the caller's transaction and must be safe to run exactly once. */
export type QcDispositionBranch = (input: QcBranchInput) => Promise<QcBranchResult>;
