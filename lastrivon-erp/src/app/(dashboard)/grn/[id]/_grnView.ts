/**
 * View rules of the GRN detail page (module C5), kept out of the page so they can be unit-tested.
 *
 * - grnLineQcView: the QC state shown on a line. A gate line shows its gate state and the QC that
 *   governs it (the decided QC for PASS / FAIL, the pending one while waiting). A line outside the
 *   gate (Company.enforceQcGate off, or the item needs no QC) that still has a quality check shows
 *   that check's own result as advisory, instead of "No QC needed" next to a failed check.
 * - grnBillingView: whether "Create vendor bill" applies. A live header-only bill (draft included)
 *   bills the whole receipt, so no further bill can be raised against it (the server refuses mixing
 *   header-only and line-matched bills, and a second header-only bill).
 */
import type { GrnLineQcState } from "@/lib/qcGate/meta";

export type QcDocBrief = { id: number; number: string; result: string; inspectionStartedAt: Date | string | null };

export type GrnLineQcInput = {
  state: GrnLineQcState;
  decided: QcDocBrief | null;
  pending: QcDocBrief | null;
};

export type GrnLineQcView = {
  state: GrnLineQcState;
  /** The QC shown on the line (linked for quality readers). */
  doc: { id: number; number: string } | null;
  /** The line is outside the QC gate: the check is information only and does not hold acceptance. */
  advisory: boolean;
};

function stateOfDoc(doc: QcDocBrief): GrnLineQcState {
  if (doc.result === "PASS") return "PASS";
  if (doc.result === "FAIL") return "FAIL";
  return doc.inspectionStartedAt ? "UNDER_INSPECTION" : "PENDING";
}

export function grnLineQcView(q: GrnLineQcInput): GrnLineQcView {
  const pick = (d: QcDocBrief | null) => (d ? { id: d.id, number: d.number } : null);
  switch (q.state) {
    case "PASS":
    case "FAIL":
      return { state: q.state, doc: pick(q.decided), advisory: false };
    case "PENDING":
    case "UNDER_INSPECTION":
      return { state: q.state, doc: pick(q.pending), advisory: false };
    case "MISSING":
      return { state: "MISSING", doc: null, advisory: false };
    default: {
      // Outside the gate: the latest check covering the line, if any, as information.
      const latest = [q.pending, q.decided].filter((d): d is QcDocBrief => d !== null).sort((a, b) => b.id - a.id)[0] ?? null;
      if (!latest) return { state: "NOT_REQUIRED", doc: null, advisory: false };
      return { state: stateOfDoc(latest), doc: pick(latest), advisory: true };
    }
  }
}

export type GrnBillingInput = {
  status: string;
  /** Vendor work-order receipts are settled through the work order, not billed from the GRN. */
  vendorWorkOrder: boolean;
  /** Accepted − returned − billed − on other line-matched drafts, summed over the lines. */
  billableQty: number;
  /** Non-cancelled bills that point at this GRN as a whole (VendorBill.grnId). */
  headerBills: { number: string; status: string }[];
  canWriteBills: boolean;
};

export type GrnBillingView = {
  canCreateBill: boolean;
  /** One line for the billing card (null when there is nothing to say). */
  note: string | null;
};

const EPS = 0.0005;

export function grnBillingView(input: GrnBillingInput): GrnBillingView {
  if (input.status !== "ACCEPTED" || input.vendorWorkOrder) return { canCreateBill: false, note: null };
  const header = input.headerBills.find((b) => b.status !== "CANCELLED") ?? null;
  if (header) {
    return {
      canCreateBill: false,
      note: header.status === "DRAFT"
        ? `The whole receipt is on draft bill ${header.number}: post or cancel it.`
        : `The whole receipt is billed on ${header.number}.`,
    };
  }
  if (input.billableQty > EPS) {
    return {
      canCreateBill: input.canWriteBills,
      note: `${Number(input.billableQty.toFixed(3)).toLocaleString("en-IN", { maximumFractionDigits: 3 })} accepted quantity is still to be billed.`,
    };
  }
  return { canCreateBill: false, note: "Everything accepted on this receipt is billed or returned." };
}
