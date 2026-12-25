/**
 * DISPATCH disposition branch of the round-3 QC gate (owner: B9a dispatchFulfilment).
 *
 * A PRE_DISPATCH QC inspects goods on a DRAFT dispatch challan before they leave; nothing has moved
 * in stock yet, so the disposition only settles the challan:
 * - recorded through POST /dispatch/:id/inspection: every line already carries acceptedQty /
 *   rejectedQty (and qty = accepted) — stamp only;
 * - decided on the quality screen instead: all accepted → every line accepted in full; all
 *   rejected → every line rejected; a partial result on a single-line challan applies to that
 *   line; a partial result over several lines waits for the per-line split (pending);
 * - nothing accepted → the DRAFT challan is cancelled (no stock, COGS or SO quantity to reverse).
 *
 * Imports types from ./types only (never from ../qcGate: import cycle).
 */
import { audit } from "../api";
import type { QcBranchInput, QcBranchResult } from "./types";

const EPS = 0.001;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export async function postDispatchDisposition(input: QcBranchInput): Promise<QcBranchResult> {
  const { tx, qc, user, qty } = input;
  if (!qc.dispatchId) return { notes: [] };
  const dc = await tx.dispatchChallan.findUnique({
    where: { id: qc.dispatchId },
    select: { id: true, number: true, status: true, notes: true, inspectedAt: true, lines: { orderBy: { id: "asc" }, select: { id: true, qty: true, acceptedQty: true, rejectedQty: true } } },
  });
  if (!dc) return { notes: ["The dispatch challan no longer exists"] };
  if (dc.status !== "DRAFT") return { notes: [`${dc.number} is ${dc.status.toLowerCase()} — nothing to apply`] };

  let lines = dc.lines.map((l) => ({ id: l.id, qty: r3(Number(l.qty)), accepted: l.acceptedQty === null ? null : r3(Number(l.acceptedQty)), rejected: r3(Number(l.rejectedQty)) }));
  const split = lines.length > 0 && lines.every((l) => l.accepted !== null);
  if (!split) {
    const remark = qc.remarks?.trim() || `Rejected at ${qc.number}`;
    if (qty.rejected <= EPS) {
      lines = lines.map((l) => ({ ...l, accepted: l.qty, rejected: 0 }));
      for (const l of lines) await tx.dispatchLine.update({ where: { id: l.id }, data: { acceptedQty: l.qty, rejectedQty: 0 } });
    } else if (qty.accepted <= EPS) {
      lines = lines.map((l) => ({ ...l, accepted: 0, rejected: l.qty }));
      for (const l of lines) await tx.dispatchLine.update({ where: { id: l.id }, data: { acceptedQty: 0, rejectedQty: l.qty, rejectionNotes: remark } });
    } else {
      const open = lines.filter((l) => l.qty > EPS);
      if (open.length !== 1 || Math.abs(qty.accepted + qty.rejected - open[0].qty) > EPS) {
        return { pending: true, reason: `Record the per-line accepted / rejected split on dispatch ${dc.number} (dispatch inspection) — ${qc.number} has a partial result` };
      }
      const only = open[0];
      await tx.dispatchLine.update({ where: { id: only.id }, data: { qty: qty.accepted, acceptedQty: qty.accepted, rejectedQty: qty.rejected, rejectionNotes: remark } });
      lines = lines.map((l) => (l.id === only.id ? { ...l, qty: qty.accepted, accepted: qty.accepted, rejected: qty.rejected } : { ...l, accepted: l.qty, rejected: 0 }));
    }
  }
  if (!dc.inspectedAt) await tx.dispatchChallan.update({ where: { id: dc.id }, data: { inspectedById: qc.decidedById ?? user.id, inspectedAt: qc.decidedAt ?? new Date() } });

  const accepted = r3(lines.reduce((s, l) => s + (l.accepted ?? 0), 0));
  const rejected = r3(lines.reduce((s, l) => s + l.rejected, 0));
  if (accepted <= EPS) {
    const note = `Cancelled: everything rejected at pre-dispatch inspection ${qc.number}`;
    const claim = await tx.dispatchChallan.updateMany({
      where: { id: dc.id, status: "DRAFT" },
      data: { status: "CANCELLED", notes: dc.notes ? `${dc.notes}\n${note}` : note },
    });
    if (claim.count === 1) {
      await audit(user.email, "CANCEL", "DispatchChallan", dc.id, tx, {
        userId: user.id,
        details: { number: dc.number, reason: "Rejected at pre-dispatch inspection", qualityCheck: qc.number, rejected },
      });
    }
    return { notes: [`${dc.number} cancelled: all ${rejected} rejected at inspection`], details: { dispatchId: dc.id, accepted, rejected, cancelled: true } };
  }
  return {
    notes: [rejected > 0 ? `${dc.number}: ${accepted} cleared to ship, ${rejected} held back` : `${dc.number}: ${accepted} cleared to ship`],
    details: { dispatchId: dc.id, accepted, rejected, cancelled: false },
  };
}
