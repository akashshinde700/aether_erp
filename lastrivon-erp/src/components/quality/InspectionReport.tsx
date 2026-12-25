import { fmtDate, fmtQty } from "@/lib/format";
import { NCR_STATUS_LABELS, STAGE_LABELS, fmtSpecNum, samplingRuleText, specText, type NcrStatusKey } from "@/lib/qualityTemplates";
import type { InspectionView } from "@/server/api/qualityTemplates";

type Company = { name: string; addressLine: string | null; city: string | null; pincode: string | null; gstin: string | null } | null;

const cellB = "border border-slate-300 px-2 py-1";
const CHUNK = 10;

/** Printable inspection report for a template-driven QC: plan, parameters, every reading, result and signatures. */
export function InspectionReport({ view, company }: { view: InspectionView; company: Company }) {
  const { qc, template: t, plan, evaluation } = view;
  const params = [...view.parameters].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id - b.id);
  const n = qc.sampleSize ?? 0;
  const byCell = new Map(view.measurements.map((m) => [`${m.parameterId}:${m.sampleNo}`, m]));
  const chunks: number[][] = [];
  for (let s = 1; s <= n; s += CHUNK) chunks.push(Array.from({ length: Math.min(CHUNK, n - s + 1) }, (_, i) => s + i));
  // The automatic result as recorded with the decision; recomputing it would use today's template.
  const auto = view.decision?.autoResult ?? evaluation?.autoResult ?? "INCOMPLETE";
  // The revision the readings were judged on: frozen at the first reading (round 3), else the one in force at the decision.
  const revision = t ? view.frozenRevision ?? view.decidedRevision ?? t.revision : null;
  const resultLabel = qc.result === "PASS" ? "ACCEPTED" : qc.result === "FAIL" ? "REJECTED" : "PENDING";
  const overridden = qc.result !== "PENDING" && auto !== qc.result;
  const uom = view.item?.uom ? ` ${view.item.uom}` : "";
  const shown = (pid: number, s: number, kind: string) => {
    const m = byCell.get(`${pid}:${s}`);
    if (!m) return { text: "—", ng: false };
    if (kind === "NUMERIC") return { text: m.numericValue === null ? "—" : fmtSpecNum(m.numericValue), ng: m.result === "NG" };
    if (kind === "TEXT") return { text: m.textValue ?? (m.result === "NG" ? "NG" : "—"), ng: m.result === "NG" };
    return { text: m.result, ng: m.result === "NG" };
  };

  return (
    <div className="text-slate-900">
      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-xs text-[11px] leading-4 text-slate-600">
            {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
            {company?.gstin ? <> · GSTIN: {company.gstin}</> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold">INSPECTION REPORT</div>
          <div className="mt-1 text-[11px] text-slate-600">
            <div><b>Report No.:</b> {qc.number}</div>
            <div><b>Date:</b> {fmtDate(qc.date)}</div>
            {t && <div><b>Plan:</b> {t.code} rev {revision}</div>}
          </div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-x-4 gap-y-2 rounded border border-slate-300 p-3 text-[11px]">
        <div><span className="text-slate-500">Inspection against</span><br /><b>{qc.refType} {qc.refNo}</b></div>
        <div><span className="text-slate-500">Item</span><br /><b>{view.item ? `${view.item.code} · ${view.item.name}` : "—"}</b></div>
        <div><span className="text-slate-500">{qc.refType === "GRN" ? "Supplier" : "Customer"}</span><br /><b>{view.source.partyName ?? "—"}</b></div>
        <div><span className="text-slate-500">Stage</span><br /><b>{STAGE_LABELS[view.stage]}</b></div>
        <div><span className="text-slate-500">Lot quantity</span><br /><b>{qc.inspectedQty !== null ? `${fmtQty(qc.inspectedQty)}${uom}` : "—"}</b></div>
        <div><span className="text-slate-500">Sampling</span><br /><b>{t ? samplingRuleText(t) : "—"} · n = {n}{plan ? ` · Ac ${plan.acceptanceNumber} / Re ${plan.rejectionNumber}` : ""}</b></div>
        <div className="col-span-2"><span className="text-slate-500">Template</span><br /><b>{t ? `${t.code} — ${t.name}` : "—"}</b></div>
        <div><span className="text-slate-500">Inspector</span><br /><b>{qc.inspector ?? qc.inspectorName ?? "—"}</b></div>
      </div>
      {plan && <p className="mt-1 text-[10px] text-slate-500">{plan.summary}. Any nonconformity on a critical parameter rejects the lot.</p>}

      <table className="mt-4 w-full border-collapse text-[11px]" style={{ breakInside: "avoid" }}>
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className={cellB}>#</th>
            <th className={cellB}>Parameter</th>
            <th className={cellB}>Specification</th>
            <th className={cellB}>Method / instrument</th>
            <th className={cellB}>Class</th>
            <th className={cellB}>Readings</th>
            <th className={cellB}>Result</th>
          </tr>
        </thead>
        <tbody>
          {params.map((p, i) => {
            const stat = evaluation?.perParameter[p.id] ?? { ok: 0, ng: 0, recorded: 0 };
            const res = stat.ng ? "NG" : stat.recorded ? "OK" : "—";
            return (
              <tr key={p.id}>
                <td className={cellB}>{i + 1}</td>
                <td className={cellB}>{p.name}{p.unit ? ` (${p.unit})` : ""}</td>
                <td className={cellB}>{specText(p)}</td>
                <td className={cellB}>{[p.method, p.instrument].filter(Boolean).join(" · ") || "—"}</td>
                <td className={cellB}>{p.isCritical ? "Critical" : "Major"}{p.isRequired ? "" : " (optional)"}</td>
                <td className={`${cellB} tabular-nums`}>{stat.recorded}/{n}{stat.ng ? ` · ${stat.ng} NG` : ""}</td>
                <td className={`${cellB} font-semibold ${res === "NG" ? "text-rose-700" : "text-emerald-700"}`}>{res}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {chunks.map((samples) => (
        <table key={samples[0]} className="mt-4 w-full border-collapse text-[10px]" style={{ breakInside: "avoid" }}>
          <thead>
            <tr className="bg-slate-100">
              <th className={`${cellB} text-left`}>Readings — samples {samples[0]}–{samples[samples.length - 1]}</th>
              {samples.map((s) => <th key={s} className={`${cellB} text-center`}>{s}</th>)}
            </tr>
          </thead>
          <tbody>
            {params.map((p) => (
              <tr key={p.id}>
                <td className={cellB}>{p.name}</td>
                {samples.map((s) => {
                  const c = shown(p.id, s, p.kind);
                  return <td key={s} className={`${cellB} text-center tabular-nums ${c.ng ? "font-bold text-rose-700 underline" : ""}`}>{c.text}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      ))}
      <p className="mt-1 text-[10px] text-slate-500">Underlined values are outside the specification (NG).</p>

      <div className="mt-4 grid grid-cols-4 gap-4 rounded border border-slate-300 p-3 text-[11px]" style={{ breakInside: "avoid" }}>
        <div><span className="text-slate-500">Automatic result</span><br /><b>{auto === "INCOMPLETE" ? "Incomplete" : auto}</b></div>
        <div>
          <span className="text-slate-500">Decision</span><br />
          <b className={qc.result === "FAIL" ? "text-rose-700" : qc.result === "PASS" ? "text-emerald-700" : ""}>{resultLabel}</b>
          {overridden && <span className="block text-[10px] text-amber-700">Inspector override (see remarks)</span>}
        </div>
        <div><span className="text-slate-500">Accepted</span><br /><b>{qc.acceptedQty !== null ? `${fmtQty(qc.acceptedQty)}${uom}` : "—"}</b></div>
        <div><span className="text-slate-500">Rejected</span><br /><b>{qc.rejectedQty !== null ? `${fmtQty(qc.rejectedQty)}${uom}` : "—"}</b></div>
        {evaluation && <div className="col-span-4 text-[10px] text-slate-600">{evaluation.reasons.join(" · ")}</div>}
        {view.ncrs.length > 0 && (
          <div className="col-span-4 text-[10px]">
            <span className="text-slate-500">Non-conformance reports: </span>
            {view.ncrs.map((x) => `${x.number} (${NCR_STATUS_LABELS[x.status as NcrStatusKey] ?? x.status})`).join(", ")}
          </div>
        )}
      </div>

      {qc.remarks && <div className="mt-3 whitespace-pre-line text-[11px]"><span className="text-slate-500">Remarks: </span>{qc.remarks}</div>}

      <div className="mt-16 grid grid-cols-3 gap-8 text-[11px] text-slate-600" style={{ breakInside: "avoid" }}>
        <div>Inspected by<span className="mt-8 block border-t border-slate-400 pt-1">{qc.inspector ?? qc.inspectorName ?? ""}</span></div>
        <div>Checked by<span className="mt-8 block border-t border-slate-400 pt-1">&nbsp;</span></div>
        <div className="text-right">Approved by (Quality)<span className="mt-8 block border-t border-slate-400 pt-1">&nbsp;</span></div>
      </div>
      <p className="mt-6 text-[10px] text-slate-400">
        Generated from the recorded readings of {qc.number}{t ? ` against inspection plan ${t.code} rev ${revision}` : ""}; valid for the referenced lot only.
      </p>
    </div>
  );
}
