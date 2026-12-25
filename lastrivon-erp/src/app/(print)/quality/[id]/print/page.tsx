import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { PrintBar } from "../../../PrintBar";
import { requirePageAccess } from "@/lib/scoping";
import { inspectionView, qcAccessError } from "@/server/api/qualityTemplates";
import { InspectionReport } from "@/components/quality/InspectionReport";
import { GatePrintSummary } from "@/components/quality/GatePrintSummary";
import { isGateCheck } from "@/lib/qcGate/meta";

export const dynamic = "force-dynamic";

export default async function QualityCertificatePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("quality");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [q, company] = await Promise.all([
    prisma.qualityCheck.findUnique({ where: { id: recordId }, include: { lines: true } }),
    prisma.company.findFirst(),
  ]);
  if (!q) notFound();
  if (await qcAccessError(user, q)) notFound();
  // Round 3: QC-gate checks also print their stage, quantities, disposition and sign-off.
  const gate = isGateCheck(q);
  const decidedBy = gate && q.decidedById ? (await prisma.user.findUnique({ where: { id: q.decidedById }, select: { name: true } }))?.name ?? null : null;
  // Template-driven inspections print the full inspection report (plan, every reading, result, signatures).
  if (q.templateId) {
    const view = await inspectionView(q.id, user);
    return (
      <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
        <PrintBar backHref={`/quality/${q.id}`} />
        <InspectionReport view={view} company={company} />
        {gate && <GatePrintSummary qc={q} decidedBy={decidedBy} />}
      </div>
    );
  }
  const overall = q.result === "PASS" ? "PASSED" : q.result === "FAIL" ? "REJECTED" : "PENDING";

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/quality/${q.id}`} />

      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-xs text-[11px] leading-4 text-slate-600">
            {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
            {company?.gstin ? <> · GSTIN: {company.gstin}</> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">QUALITY CERTIFICATE</div>
          <div className="mt-1 text-[11px] text-slate-600">
            <div><b>Certificate No.:</b> {q.number}</div>
            <div><b>Date:</b> {fmtDate(q.date)}</div>
          </div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-4 rounded border border-slate-300 p-3 text-[12px]">
        <div><span className="text-slate-500">Inspection against</span><br /><b>{q.refType} {q.refNo}</b></div>
        <div><span className="text-slate-500">Inspector</span><br /><b>{q.inspector ?? "—"}</b></div>
        <div><span className="text-slate-500">Overall result</span><br /><b className={q.result === "FAIL" ? "text-rose-700" : q.result === "PASS" ? "text-emerald-700" : ""}>{overall}</b></div>
      </div>
      {gate && <GatePrintSummary qc={q} decidedBy={decidedBy} />}

      <table className="mt-5 w-full border-collapse text-[12px]">
        <thead>
          <tr className="bg-slate-100">
            <th className="border border-slate-300 px-2 py-1.5 text-left">#</th>
            <th className="border border-slate-300 px-2 py-1.5 text-left">Parameter</th>
            <th className="border border-slate-300 px-2 py-1.5 text-left">Expected</th>
            <th className="border border-slate-300 px-2 py-1.5 text-left">Actual</th>
            <th className="border border-slate-300 px-2 py-1.5 text-left">Result</th>
          </tr>
        </thead>
        <tbody>
          {q.lines.map((l, i) => (
            <tr key={l.id}>
              <td className="border border-slate-300 px-2 py-1.5">{i + 1}</td>
              <td className="border border-slate-300 px-2 py-1.5">{l.parameter}</td>
              <td className="border border-slate-300 px-2 py-1.5">{l.expected ?? "—"}</td>
              <td className="border border-slate-300 px-2 py-1.5">{l.actual ?? "—"}</td>
              <td className={`border border-slate-300 px-2 py-1.5 font-semibold ${l.result === "FAIL" ? "text-rose-700" : "text-emerald-700"}`}>{l.result}</td>
            </tr>
          ))}
          {q.lines.length === 0 && (
            <tr><td colSpan={5} className="border border-slate-300 px-2 py-4 text-center text-slate-400">No parameters recorded.</td></tr>
          )}
        </tbody>
      </table>

      {q.remarks && (
        <div className="mt-4 whitespace-pre-line text-[12px]"><span className="text-slate-500">Remarks: </span>{q.remarks}</div>
      )}

      <div className="mt-16 flex justify-between text-[11px] text-slate-600">
        <div>Inspected by: <span className="block w-40 border-t border-slate-400 pt-1 mt-8">{q.inspector ?? ""}</span></div>
        <div className="text-right">Authorised signatory: <span className="block w-40 border-t border-slate-400 pt-1 mt-8">&nbsp;</span></div>
      </div>
      <p className="mt-6 text-[10px] text-slate-400">
        This certificate is generated from the recorded inspection results and is valid for the referenced lot only.
      </p>
    </div>
  );
}
