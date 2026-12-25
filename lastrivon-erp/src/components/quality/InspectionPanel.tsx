import Link from "next/link";
import { FileWarning, ListChecks, TriangleAlert } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { fmtDate, fmtQty } from "@/lib/format";
import { Badge } from "@/components/ui";
import { MATCHED_BY_LABELS, NCR_STATUS_LABELS, STAGE_LABELS, rankTemplates, samplingRuleText, type NcrStatusKey } from "@/lib/qualityTemplates";
import {
  activeTemplateChoices, inspectionView, ncrFormOptions, ncrPrefillFromView, type InspectionView,
} from "@/server/api/qualityTemplates";
import { ApplyTemplateForm } from "./ApplyTemplateForm";
import { MeasurementGrid } from "./MeasurementGrid";
import { NcrDialog } from "./NcrDialog";
import { dispositionChoices, gateBranchOf } from "./gateChoices";

async function candidatesFor(view: InspectionView) {
  const choices = await activeTemplateChoices();
  const ranked = rankTemplates(choices, { stage: view.stage, itemId: view.item?.id ?? null, categoryId: view.item?.categoryId ?? null });
  const candidates = ranked.map((r) => ({ ...r.template, matchedBy: r.matchedBy }));
  // A gate check keeps its stage (round 3): templates of other stages are refused on the server, so they are not offered.
  const others = choices.filter((c) => !candidates.some((x) => x.id === c.id) && (!view.gate.isGate || !view.gate.stage || c.stage === view.gate.stage));
  return { candidates, others };
}

/** Items a template may be applied for: a check of one GRN line inspects that line's item only. */
function itemsFor(view: InspectionView) {
  const line = view.gate.grnLine;
  return line ? view.source.items.filter((i) => i.id === line.itemId) : view.source.items;
}

/**
 * Template inspection on the QC detail page: the plan, the measurement grid with the live automatic
 * result, the override / quantities, and NCRs. For a pending free-form check without parameters it
 * offers to inspect with a template instead. Renders nothing for free-form checks with parameters.
 */
export async function InspectionPanel({ qcId, user }: { qcId: number; user: SessionUser }) {
  let view: InspectionView;
  try {
    view = await inspectionView(qcId, user);
  } catch {
    return null;
  }
  const canWrite = can(user.role, "quality", "write");
  const pending = view.qc.result === "PENDING";

  if (!view.template) {
    if (!pending || !canWrite || view.qc.legacyLineCount > 0) return null;
    const { candidates, others } = await candidatesFor(view);
    return (
      <section className="mt-5 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 flex items-start gap-2">
          <ListChecks className="mt-0.5 h-4 w-4 text-indigo-600" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Inspect with a template</h3>
            <p className="text-xs text-slate-500">
              Use a quality template to size the sample from the lot and record each parameter per sample; the result is worked out from the readings.
              {candidates[0] && <> Suggested: <b>{candidates[0].code}</b> ({MATCHED_BY_LABELS[candidates[0].matchedBy].toLowerCase()}).</>}
            </p>
          </div>
        </div>
        <ApplyTemplateForm qcId={view.qc.id} candidates={candidates} others={others} items={itemsFor(view)} defaultLot={view.qc.inspectedQty} />
      </section>
    );
  }

  const t = view.template;
  const plan = view.plan;
  const editable = pending && canWrite && !view.planError && !!view.qc.sampleSize;
  const uom = view.item?.uom ?? null;
  const showNcr = canWrite && (view.qc.result === "FAIL" || (view.qc.rejectedQty ?? 0) > 0);
  const [ncrOptions, replan] = await Promise.all([
    showNcr ? ncrFormOptions(user) : Promise.resolve(null),
    pending && canWrite && view.planError ? candidatesFor(view) : Promise.resolve(null),
  ]);
  const prefill = ncrPrefillFromView(view);
  // Round 3: a gate check records the reject disposition with the result (sign-off is checked on the server).
  const gateGrid = view.gate.isGate
    ? {
      dispositions: dispositionChoices(gateBranchOf({ stage: view.gate.stage, refType: view.qc.refType, operationId: view.gate.operationId })),
      defaultDisposition: view.gate.rejectDisposition ?? (view.qc.refType === "GRN" ? "RETURN_TO_VENDOR" : null),
    }
    : null;
  const shownRevision = view.frozenRevision ?? view.decidedRevision ?? t.revision;

  return (
    <section className="mt-5 space-y-4">
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">Inspection plan</div>
            <h3 className="mt-0.5 text-sm font-semibold text-slate-900">
              {can(user.role, "quality-templates", "read")
                ? <Link href={`/quality-templates/${t.id}`} className="text-indigo-700 hover:underline">{t.code}</Link>
                : t.code}
              <span className="font-normal text-slate-500"> r{shownRevision} · {t.name}</span>
            </h3>
            {view.frozenRevision !== null && view.frozenRevision !== t.revision && (
              <p className="mt-0.5 text-[11px] text-amber-700">
                Frozen on r{view.frozenRevision} at the first reading; the template is now r{t.revision}. Parameters and limits shown are r{view.frozenRevision}&apos;s — re-apply the template to move to r{t.revision}.
              </p>
            )}
            {view.frozenRevision === null && view.decidedRevision !== null && view.decidedRevision !== t.revision && (
              <p className="mt-0.5 text-[11px] text-amber-700">
                Recorded under r{view.decidedRevision}; the template is now r{t.revision}. Numeric limits shown are the ones the readings were judged against.
              </p>
            )}
            {t.instructions && <p className="mt-1 max-w-3xl whitespace-pre-line text-xs text-slate-500">{t.instructions}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge status={t.stage} label={STAGE_LABELS[t.stage]} />
            {!t.isActive && <Badge status="INACTIVE" label="Template inactive" />}
          </div>
        </div>
        <dl className="mb-4 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-6">
          <div><dt className="text-slate-500">Item</dt><dd className="font-medium text-slate-800">{view.item ? `${view.item.code}` : "—"}</dd></div>
          <div><dt className="text-slate-500">Lot quantity</dt><dd className="font-medium tabular-nums text-slate-800">{view.qc.inspectedQty !== null ? `${fmtQty(view.qc.inspectedQty)}${uom ? ` ${uom}` : ""}` : "—"}</dd></div>
          <div><dt className="text-slate-500">Sampling</dt><dd className="font-medium text-slate-800">{samplingRuleText(t)}</dd></div>
          <div><dt className="text-slate-500">Sample size</dt><dd className="font-medium tabular-nums text-slate-800">{view.qc.sampleSize ?? "—"}</dd></div>
          <div><dt className="text-slate-500">Accept / reject on</dt><dd className="font-medium tabular-nums text-slate-800">{plan ? `≤ ${plan.acceptanceNumber} / ≥ ${plan.rejectionNumber} NG` : "—"}</dd></div>
          <div><dt className="text-slate-500">{view.source.refType === "GRN" ? "Supplier" : "Customer"}</dt><dd className="font-medium text-slate-800">{view.source.partyName ?? "—"}</dd></div>
        </dl>
        {plan && <p className="mb-3 text-[11px] text-slate-500">{plan.summary}. Any NG on a critical parameter fails the lot.</p>}
        {view.planError && (
          <div className="mb-4 rounded-lg bg-amber-50 px-4 py-3 text-xs text-amber-800 ring-1 ring-amber-200">
            <div className="flex items-center gap-1.5 font-medium"><TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" />{view.planError}</div>
            {replan && (
              <div className="mt-3 rounded-lg bg-white p-3 ring-1 ring-amber-100">
                <ApplyTemplateForm qcId={view.qc.id} candidates={replan.candidates} others={replan.others} items={itemsFor(view)}
                  defaultLot={view.qc.inspectedQty} currentTemplateId={t.id} compact />
              </div>
            )}
          </div>
        )}
        {view.qc.sampleSize ? (
          // Keyed so a re-plan (other template / sample size) or a recorded result remounts the grid with the server's readings.
          <MeasurementGrid key={`${t.id}:${view.qc.sampleSize}:${view.qc.result}`}
            qcId={view.qc.id} qcNumber={view.qc.number} parameters={view.parameters} sampleSize={view.qc.sampleSize}
            acceptanceNumber={plan?.acceptanceNumber ?? 0} lotQty={view.qc.inspectedQty} uom={uom} editable={editable} finalResult={view.qc.result}
            acceptedQty={view.qc.acceptedQty} rejectedQty={view.qc.rejectedQty} readingsVersion={view.readingsVersion}
            recordedAuto={view.decision?.autoResult ?? null} gate={gateGrid}
            initial={view.measurements.map((m) => ({
              parameterId: m.parameterId, sampleNo: m.sampleNo, numericValue: m.numericValue, passFail: m.passFail, textValue: m.textValue, result: m.result,
            }))} />
        ) : <p className="text-sm text-slate-500">No sample size recorded for this inspection.</p>}
      </div>

      {(view.ncrs.length > 0 || showNcr) && (
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileWarning className="h-4 w-4 text-rose-600" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-slate-800">Non-conformance</h3>
            </div>
            {showNcr && ncrOptions && (
              <NcrDialog prefill={{ ...prefill, checkNumber: view.qc.number }} options={ncrOptions} me={user.id} variant={view.ncrs.length ? "secondary" : "danger"}
                label={view.ncrs.length ? "Raise another NCR" : "Create NCR"} />
            )}
          </div>
          {view.ncrs.length ? (
            <ul className="divide-y divide-slate-100 text-sm">
              {view.ncrs.map((n) => (
                <li key={n.id} className="flex flex-wrap items-center gap-3 py-2">
                  <Link href={`/quality-templates/ncr/${n.id}`} className="font-medium text-indigo-700 hover:underline">{n.number}</Link>
                  <span className="text-xs text-slate-500">{fmtDate(n.date)} · qty {fmtQty(n.qty)}</span>
                  {n.disposition && <Badge status={n.disposition} />}
                  <Badge status={n.status} label={NCR_STATUS_LABELS[n.status as NcrStatusKey] ?? n.status} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-slate-500">The lot failed. Raise an NCR to record the disposition, root cause and corrective action.</p>
          )}
        </div>
      )}
    </section>
  );
}
