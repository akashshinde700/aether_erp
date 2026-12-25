import Link from "next/link";
import { FileWarning, ShieldCheck } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { prisma, type DbClient } from "@/lib/db";
import { can } from "@/lib/permissions";
import { canOpen } from "@/lib/actionCenter";
import { openableJobcardIds, productionBatchWhereForUser } from "@/lib/scoping";
import { hasGrant } from "@/lib/grants";
import { fmtDate, fmtQty } from "@/lib/format";
import { Badge } from "@/components/ui";
import { QC_DERIVED_LABELS, isGateCheck, qcDerivedStatus, type QcDerivedStatus } from "@/lib/qcGate/meta";
import { NCR_DISPOSITION_LABELS, NCR_STATUS_LABELS, STAGE_LABELS, isQualityStage, type NcrDispositionKey, type NcrStatusKey } from "@/lib/qualityTemplates";
import { inspectionView, ncrFormOptions, ncrPrefillFromView } from "@/server/api/qualityTemplates";
import { Stepper } from "./bits";
import { GateActions } from "./GateActions";
import { gateBranchOf } from "./gateChoices";
import { NcrDialog } from "./NcrDialog";

/** Badge key (statusTone) per derived QC status. */
export const DERIVED_TONE: Record<QcDerivedStatus, string> = {
  PENDING: "PENDING", UNDER_INSPECTION: "UNDER_INSPECTION", APPROVED: "APPROVED", REJECTED: "REJECTED", REWORK_REQUIRED: "FAIL", DISPOSITION_PENDING: "QC_PENDING",
};

const STEPS = [
  { key: "RAISED", label: "Raised" },
  { key: "INSPECTING", label: "Under inspection" },
  { key: "DECIDED", label: "Decided" },
  { key: "POSTED", label: "Disposition posted" },
];

function stepOf(derived: QcDerivedStatus): { current: string; finished: boolean } {
  if (derived === "PENDING") return { current: "RAISED", finished: false };
  if (derived === "UNDER_INSPECTION") return { current: "INSPECTING", finished: false };
  if (derived === "DISPOSITION_PENDING") return { current: "POSTED", finished: false };
  return { current: "POSTED", finished: true };
}

/** The page a gate check came from; a production batch or a work order source carries its id for the row check. */
export type GateSource = { href: string; label: string; productionBatchId?: number; jobcardId?: number };

/**
 * Whether the viewer may open the check's source page: read on its module (a Department Head or an
 * Operator cannot open GRNs or dispatches) and, for a production batch or a work order, its row scope
 * as well (those pages answer "not found" outside it). The panel shows any other source as plain text.
 */
export async function canOpenGateSource(
  user: SessionUser,
  source: Pick<GateSource, "href" | "productionBatchId" | "jobcardId">,
  db: DbClient = prisma,
): Promise<boolean> {
  if (!canOpen(user.role, source.href)) return false;
  if (source.productionBatchId) {
    const scope = await productionBatchWhereForUser(user, db);
    return (await db.productionBatch.count({ where: { AND: [{ id: source.productionBatchId }, scope] } })) > 0;
  }
  if (source.jobcardId) return (await openableJobcardIds(user, [source.jobcardId], db)).length > 0;
  return true;
}

/**
 * Round-3 QC gate block on the QC detail page: stepper, stage and derived status, the source link,
 * quantities and reject disposition, the sign-off record and the allowed actions (start inspection,
 * decide a check without template, post / retry the disposition), plus NCRs of checks without a
 * template (template inspections show theirs in the inspection panel). Renders nothing for legacy checks.
 */
export async function GatePanel({ qcId, user }: { qcId: number; user: SessionUser }) {
  const qc = await prisma.qualityCheck.findUnique({
    where: { id: qcId },
    include: {
      grnLine: { select: { id: true, qty: true, item: { select: { code: true, name: true, uom: { select: { code: true } } } } } },
      operation: { select: { id: true, sequence: true, process: { select: { code: true, name: true } } } },
      ncrs: { orderBy: { id: "asc" }, select: { id: true, number: true, status: true, disposition: true } },
    },
  });
  if (!qc || !isGateCheck(qc)) return null;
  const derived = qcDerivedStatus(qc);
  const canWrite = can(user.role, "quality", "write");
  const canSignOff = await hasGrant(user, "QC_SIGNOFF");
  const decidedBy = qc.decidedById ? await prisma.user.findUnique({ where: { id: qc.decidedById }, select: { name: true } }) : null;
  const branch = gateBranchOf(qc);
  const uom = qc.grnLine?.item.uom?.code ?? null;
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const q = (v: unknown) => (n(v) === null ? "—" : `${fmtQty(n(v)!)}${uom ? ` ${uom}` : ""}`);
  const source: GateSource | null = qc.grnId
    ? { href: `/grn/${qc.grnId}`, label: `GRN ${qc.refNo}${qc.grnLine ? ` · line ${qc.grnLine.item.code}` : ""}` }
    : qc.dispatchId ? { href: `/dispatch/${qc.dispatchId}`, label: `Dispatch ${qc.refNo}` }
      : qc.productionBatchId ? { href: `/production/${qc.productionBatchId}`, label: `Production ${qc.refNo}`, productionBatchId: qc.productionBatchId }
        : qc.jobcardId ? { href: `/jobcards/${qc.jobcardId}`, label: `Jobcard ${qc.refNo}${qc.operation ? ` · op ${qc.operation.sequence}${qc.operation.process ? ` ${qc.operation.process.code}` : ""}` : ""}`, jobcardId: qc.jobcardId }
          : null;
  const sourceOpen = source ? await canOpenGateSource(user, source) : false;
  const step = stepOf(derived);
  const rejected = n(qc.rejectedQty) ?? 0;
  const showNcr = !qc.templateId && (qc.result === "FAIL" || rejected > 0);
  const ncrData = showNcr && canWrite
    ? await Promise.all([inspectionView(qc.id, user).catch(() => null), ncrFormOptions(user)])
    : null;

  return (
    <section className="mt-5 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <ShieldCheck className="mt-0.5 h-4 w-4 text-indigo-600" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-semibold text-slate-900">QC gate</h3>
            <p className="text-xs text-slate-500">
              {qc.autoCreated ? "Raised automatically" : "Gate check"}{source
                ? <> for {sourceOpen ? <Link href={source.href} className="text-indigo-700 hover:underline">{source.label}</Link> : source.label}</>
                : ` for ${qc.refType} ${qc.refNo}`}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {qc.stage && <Badge status={qc.stage} label={isQualityStage(qc.stage) ? STAGE_LABELS[qc.stage] : qc.stage} />}
          <Badge status={DERIVED_TONE[derived]} label={QC_DERIVED_LABELS[derived]} />
        </div>
      </div>
      <Stepper steps={STEPS} current={step.current} finished={step.finished} />
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-4 lg:grid-cols-7">
        <div><dt className="text-slate-500">Inspected</dt><dd className="font-medium tabular-nums text-slate-800">{q(qc.inspectedQty)}</dd></div>
        <div><dt className="text-slate-500">Accepted</dt><dd className="font-medium tabular-nums text-emerald-700">{qc.result === "PENDING" ? "—" : q(qc.acceptedQty)}</dd></div>
        <div><dt className="text-slate-500">Rejected</dt><dd className="font-medium tabular-nums text-rose-700">{qc.result === "PENDING" ? "—" : q(qc.rejectedQty)}</dd></div>
        <div><dt className="text-slate-500">Reject disposition</dt><dd className="font-medium text-slate-800">{qc.rejectDisposition ? NCR_DISPOSITION_LABELS[qc.rejectDisposition as NcrDispositionKey] ?? qc.rejectDisposition : rejected > 0 ? "Not chosen" : "—"}</dd></div>
        {(n(qc.reworkQty) ?? 0) > 0 && <div><dt className="text-slate-500">Rework</dt><dd className="font-medium tabular-nums text-slate-800">{q(qc.reworkQty)}</dd></div>}
        {(n(qc.scrapQty) ?? 0) > 0 && <div><dt className="text-slate-500">Scrap</dt><dd className="font-medium tabular-nums text-slate-800">{q(qc.scrapQty)}</dd></div>}
        <div><dt className="text-slate-500">Inspection started</dt><dd className="font-medium text-slate-800">{qc.inspectionStartedAt ? fmtDate(qc.inspectionStartedAt) : "—"}</dd></div>
        <div><dt className="text-slate-500">Disposition posted</dt><dd className="font-medium text-slate-800">{qc.dispositionPostedAt ? fmtDate(qc.dispositionPostedAt) : qc.result === "PENDING" ? "—" : "Pending"}</dd></div>
      </dl>
      <div className="mt-4 rounded-lg bg-slate-50 px-4 py-3 text-xs ring-1 ring-slate-200">
        <div className="font-medium text-slate-700">QC sign-off</div>
        <p className="mt-0.5 text-slate-600">
          {qc.decidedAt
            ? <>Decided by <b>{decidedBy?.name ?? "—"}</b> on {fmtDate(qc.decidedAt)}.</>
            : "Not decided yet. The decision needs the QC sign-off grant (managers hold it implicitly)."}
          {qc.operationId && " The operator who ran the operation cannot sign off its own check."}
          {qc.result === "PENDING" && <> You {canSignOff ? "hold" : "do not hold"} QC sign-off.</>}
        </p>
      </div>
      <GateActions qcId={qc.id} qcNumber={qc.number} derived={derived} result={qc.result} hasTemplate={!!qc.templateId}
        started={!!qc.inspectionStartedAt} canWrite={canWrite} canSignOff={canSignOff} branch={branch} inspectedQty={n(qc.inspectedQty)} uom={uom}
        rejectDisposition={qc.rejectDisposition} rejectedQty={n(qc.rejectedQty)} />
      {!qc.templateId && (qc.ncrs.length > 0 || showNcr) && (
        <div className="mt-4 border-t border-slate-100 pt-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2"><FileWarning className="h-4 w-4 text-rose-600" aria-hidden="true" /><h4 className="text-sm font-semibold text-slate-800">Non-conformance</h4></div>
            {ncrData?.[0] && (
              <NcrDialog prefill={{ ...ncrPrefillFromView(ncrData[0]), checkNumber: qc.number }} options={ncrData[1]} me={user.id}
                variant={qc.ncrs.length ? "secondary" : "danger"} label={qc.ncrs.length ? "Raise another NCR" : "Create NCR"} />
            )}
          </div>
          {qc.ncrs.length ? (
            <ul className="flex flex-wrap gap-3 text-sm">
              {qc.ncrs.map((x) => (
                <li key={x.id} className="flex items-center gap-2">
                  <Link href={`/quality-templates/ncr/${x.id}`} className="font-medium text-indigo-700 hover:underline">{x.number}</Link>
                  <Badge status={x.status} label={NCR_STATUS_LABELS[x.status as NcrStatusKey] ?? x.status} />
                </li>
              ))}
            </ul>
          ) : <p className="text-xs text-slate-500">Quantity was rejected. Raise an NCR to record the root cause and corrective action.</p>}
        </div>
      )}
    </section>
  );
}
