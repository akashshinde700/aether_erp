/**
 * GRN (INCOMING) disposition branch of the QC gate — owned by B2 inwardQc.
 *
 * Moves no stock: grn/accept posts the accepted quantity into its store and the rejected quantity
 * never enters stock. The branch only
 * - records the rejection reason on the GRN line (the QC remarks, unless the line already has one),
 *   so the accept and the rejections register show why the quantity was refused (not for a
 *   USE_AS_IS concession, whose quantity grn/accept takes into stock: see qcAcceptedFor);
 * - on PASS, releases quarantined lots of the GRN through the round-2 lots hook (a no-op while the
 *   GRN is still pending: lots are recorded only after acceptance).
 */
import { releaseLotsForQualityCheck } from "@/server/api/lots";
import type { QcBranchInput, QcBranchResult } from "./types";

const REASON_MAX = 500;

/** The reason a GRN line was rejected at inward QC: the QC remarks, else a reference to the QC. */
export function qcRejectReason(qc: { number: string; remarks: string | null }): string {
  const remarks = qc.remarks?.trim();
  return (remarks ? remarks : `Rejected at inward QC ${qc.number}`).slice(0, REASON_MAX);
}

export async function postGrnDisposition({ tx, qc, user, qty }: QcBranchInput): Promise<QcBranchResult> {
  const notes: string[] = [];
  // USE_AS_IS (accepted under deviation) is taken into stock at grn/accept: nothing is refused.
  if (qc.grnLineId && qty.rejected > 0 && qty.disposition !== "USE_AS_IS") {
    const set = await tx.grnLine.updateMany({
      where: { id: qc.grnLineId, rejectReason: null },
      data: { rejectReason: qcRejectReason(qc) },
    });
    if (set.count) notes.push(`Rejection reason recorded on the GRN line (${qty.rejected} rejected)`);
  }
  let lotsReleased: string[] = [];
  if (qc.result === "PASS") {
    lotsReleased = await releaseLotsForQualityCheck(tx, qc.id, user);
    if (lotsReleased.length) notes.push(`Lots released: ${lotsReleased.join(", ")}`);
  }
  return { notes, lotsReleased, details: { disposition: qty.disposition } };
}
