/**
 * OPERATION (IN_PROCESS) disposition branch of the QC gate.
 *
 * Owner: B7 opExecution (edits only this file). The plan asks this branch to post nothing: "the
 * OPERATION disposition branch only stamps dispositionPostedAt" (postQcDisposition stamps it when it
 * claims the row). No stock moves for an in-process inspection — the parts never left the shop floor.
 * The sequence lock (src/lib/opSequence.ts, Company.enforceOperationSequence) reads the QC result
 * itself: PASS, or FAIL disposed USE_AS_IS, clears the next sequence group; any other FAIL keeps it
 * blocked until the operation is reworked and passes a re-inspection (or a manager overrides).
 *
 * This branch only describes the outcome for the audit trail and the QC page (read-only queries).
 *
 * Contract (see src/lib/qcGate.ts): runs inside the caller's transaction, exactly once per QC
 * (postQcDisposition claims the row first). Import types from ./types only — never from ../qcGate
 * (runtime import cycle). ../opSequence is a pure module with no imports.
 */
import { operationRef } from "../opSequence";
import type { QcBranchInput, QcBranchResult } from "./types";

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

export async function postOperationDisposition(input: QcBranchInput): Promise<QcBranchResult> {
  const { tx, qc, qty } = input;
  if (!qc.operationId) return { notes: [], details: { operation: null } };
  const op = await tx.jobcardOperation.findUnique({
    where: { id: qc.operationId },
    select: { id: true, sequence: true, processName: true, jobcard: { select: { number: true } } },
  });
  if (!op) return { notes: ["The inspected operation no longer exists"], details: { operationId: qc.operationId } };
  const ref = operationRef(op.jobcard.number, op.sequence);
  const label = `${ref} ${op.processName}`;
  const cleared = qc.result === "PASS" || (qc.result === "FAIL" && qty.disposition === "USE_AS_IS");
  const notes: string[] = [];
  if (cleared) {
    notes.push(`${label}: in-process inspection cleared — the next operation may start`);
  } else {
    notes.push(`${label}: in-process inspection failed — rework the operation and record a re-inspection`);
  }
  if (qty.rejected > 0) {
    const split = [qty.rework > 0 ? `${fmt(qty.rework)} to rework` : null, qty.scrap > 0 ? `${fmt(qty.scrap)} to scrap` : null].filter(Boolean).join(", ");
    notes.push(`${fmt(qty.rejected)} rejected${split ? ` (${split})` : ""}${qty.disposition ? ` · ${qty.disposition.replace(/_/g, " ").toLowerCase()}` : ""}`);
  }
  return {
    notes,
    details: {
      operationId: op.id,
      operationRef: ref,
      cleared,
      accepted: qty.accepted,
      rejected: qty.rejected,
      ...(qty.disposition ? { disposition: qty.disposition } : {}),
    },
  };
}
