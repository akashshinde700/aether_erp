import { NCR_DISPOSITIONS, NCR_DISPOSITION_LABELS, type NcrDispositionKey } from "@/lib/qualityTemplates";

/**
 * Reject dispositions offered for a QC-gate check, per disposition branch: a GRN can go back to the
 * supplier but is not reworked here; made parts (operation, production, dispatch) cannot be returned
 * to a vendor. Plain module (no "use client") so server and client components share it.
 */
export function dispositionChoices(branch: string | null): { value: NcrDispositionKey; label: string }[] {
  return NCR_DISPOSITIONS
    .filter((d) => (branch === "GRN" ? d !== "REWORK" : d !== "RETURN_TO_VENDOR"))
    .map((d) => ({ value: d, label: NCR_DISPOSITION_LABELS[d] }));
}

/** Which disposition branch a gate check posts to (mirrors the server's stage / source mapping). */
export function gateBranchOf(qc: { stage: string | null; refType: string; operationId?: number | null }): string | null {
  if (qc.stage === "INCOMING" || qc.refType === "GRN") return "GRN";
  if (qc.stage === "PRE_DISPATCH" || qc.refType === "DISPATCH") return "DISPATCH";
  if (qc.stage === "IN_PROCESS" || qc.operationId) return "OPERATION";
  if (qc.stage === "FINAL" || qc.refType === "PRODUCTION") return "PRODUCTION";
  return null;
}
