import { fmtDate, fmtQty } from "@/lib/format";
import { QC_DERIVED_LABELS, qcDerivedStatus } from "@/lib/qcGate/meta";
import { NCR_DISPOSITION_LABELS, STAGE_LABELS, isQualityStage, type NcrDispositionKey } from "@/lib/qualityTemplates";

type GateRow = {
  stage: string | null; result: string; autoCreated: boolean; inspectionStartedAt: Date | null; dispositionPostedAt: Date | null;
  rejectDisposition: string | null; acceptedQty: unknown; rejectedQty: unknown; reworkQty: unknown; scrapQty: unknown;
  decidedAt: Date | null; templateRevision: number | null;
};

/** QC-gate facts on the printed certificate / inspection report: stage, status, quantities, disposition and sign-off. */
export function GatePrintSummary({ qc, decidedBy }: { qc: GateRow; decidedBy: string | null }) {
  const derived = qcDerivedStatus(qc);
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const qty = (v: unknown) => (n(v) === null ? "—" : fmtQty(n(v)!));
  return (
    <div className="mt-4 grid grid-cols-4 gap-4 rounded border border-slate-300 p-3 text-[12px] break-inside-avoid">
      <div><span className="text-slate-500">QC gate stage</span><br /><b>{isQualityStage(qc.stage) ? STAGE_LABELS[qc.stage] : "—"}</b></div>
      <div><span className="text-slate-500">Status</span><br /><b>{QC_DERIVED_LABELS[derived]}</b></div>
      <div><span className="text-slate-500">Accepted / rejected</span><br /><b>{qc.result === "PENDING" ? "—" : `${qty(qc.acceptedQty)} / ${qty(qc.rejectedQty)}`}</b></div>
      <div><span className="text-slate-500">Reject disposition</span><br /><b>{qc.rejectDisposition ? NCR_DISPOSITION_LABELS[qc.rejectDisposition as NcrDispositionKey] ?? qc.rejectDisposition : "—"}</b>
        {(n(qc.reworkQty) ?? 0) > 0 && <> · rework {qty(qc.reworkQty)}</>}{(n(qc.scrapQty) ?? 0) > 0 && <> · scrap {qty(qc.scrapQty)}</>}</div>
      <div><span className="text-slate-500">Signed off by</span><br /><b>{decidedBy ?? "—"}</b>{qc.decidedAt && <> · {fmtDate(qc.decidedAt)}</>}</div>
      <div><span className="text-slate-500">Inspection started</span><br /><b>{qc.inspectionStartedAt ? fmtDate(qc.inspectionStartedAt) : "—"}</b></div>
      <div><span className="text-slate-500">Disposition posted</span><br /><b>{qc.dispositionPostedAt ? fmtDate(qc.dispositionPostedAt) : qc.result === "PENDING" ? "—" : "Pending"}</b></div>
      <div><span className="text-slate-500">Template revision judged</span><br /><b>{qc.templateRevision !== null ? `r${qc.templateRevision}` : "—"}</b></div>
    </div>
  );
}
