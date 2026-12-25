import Link from "next/link";
import { notFound } from "next/navigation";
import { TriangleAlert } from "lucide-react";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { Badge, PageHeader } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { Tile } from "@/components/quality/bits";
import { TemplateActions } from "@/components/quality/TemplateActions";
import { SamplingCalculator } from "@/components/quality/SamplingCalculator";
import { PARAM_KIND_LABELS, STAGE_LABELS, samplingRuleText, specText, type ParamKindKey } from "@/lib/qualityTemplates";
import { paramSpecOf } from "@/server/api/qualityTemplates";
import { qualityWhereForUser } from "@/server/api/qualitySource";

export const dynamic = "force-dynamic";

export default async function QualityTemplateDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("quality-templates");
  const { id } = await params;
  const templateId = posInt(id);
  if (!templateId) notFound();
  const t = await prisma.qualityTemplate.findUnique({
    where: { id: templateId },
    include: {
      parameters: { orderBy: [{ sequence: "asc" }, { id: "asc" }] },
      item: { select: { id: true, code: true, name: true } }, category: { select: { id: true, name: true } }, process: { select: { id: true, code: true, name: true } },
      _count: { select: { checks: true } },
    },
  });
  if (!t) notFound();
  const canWrite = can(user.role, "quality-templates", "write");
  const canQuality = can(user.role, "quality", "read");
  const canInspect = can(user.role, "quality", "write");
  const qcScope = canQuality ? await qualityWhereForUser(user) : { id: -1 };
  const [byResult, recent, history, twins] = await Promise.all([
    prisma.qualityCheck.groupBy({ by: ["result"], where: { AND: [qcScope, { templateId: t.id }] }, _count: { _all: true } }),
    canQuality
      ? prisma.qualityCheck.findMany({ where: { AND: [qcScope, { templateId: t.id }] }, orderBy: { id: "desc" }, take: 10, select: { id: true, number: true, date: true, refType: true, refNo: true, result: true, sampleSize: true, inspectedQty: true } })
      : Promise.resolve([]),
    prisma.auditLog.findMany({ where: { entity: "QualityTemplate", entityId: t.id }, orderBy: { id: "desc" }, take: 25 }),
    t.isActive
      ? prisma.qualityTemplate.findMany({ where: { id: { not: t.id }, isActive: true, stage: t.stage, itemId: t.itemId, categoryId: t.categoryId, processId: t.processId }, select: { id: true, code: true } })
      : Promise.resolve([]),
  ]);
  const count = (r: string) => byResult.find((x) => x.result === r)?._count._all ?? 0;
  const visibleChecks = count("PENDING") + count("PASS") + count("FAIL");
  const scope = t.item ? `Item ${t.item.code} · ${t.item.name}` : t.category ? `Category ${t.category.name}` : "All items (stage default)";
  const sampling = { samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: t.samplePercent === null ? null : Number(t.samplePercent), aqlLevel: t.aqlLevel };
  const specs = t.parameters.map(paramSpecOf);

  return (
    <div>
      <PageHeader title={`${t.code} · ${t.name}`} subtitle={`Revision r${t.revision} · ${STAGE_LABELS[t.stage]} inspection · ${scope}`}
        actions={<TemplateActions id={t.id} code={t.code} name={t.name} stage={t.stage} isActive={t.isActive} canWrite={canWrite} canInspect={canInspect} checkCount={t._count.checks} />} />

      {twins.length > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-4 py-3 text-xs text-amber-800 ring-1 ring-amber-200">
          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {twins.map((x, i) => <span key={x.id}>{i ? ", " : ""}<Link href={`/quality-templates/${x.id}`} className="font-medium underline">{x.code}</Link></span>)}
            {" "}{twins.length === 1 ? "has" : "have"} the same stage and scope. The most recently revised one is picked automatically — deactivate the one no longer in use.
          </span>
        </div>
      )}

      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="Inspections" value={visibleChecks}
          sub={visibleChecks === t._count.checks ? `${count("PENDING")} pending` : `${count("PENDING")} pending · ${t._count.checks} in all`} />
        <Tile label="Passed" value={count("PASS")} tone="green" />
        <Tile label="Failed" value={count("FAIL")} tone={count("FAIL") ? "red" : "slate"} />
        <Tile label="Parameters" value={t.parameters.length} sub={`${t.parameters.filter((p) => p.isCritical).length} critical`} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <DetailGrid items={[
            { label: "Status", value: <Badge status={t.isActive ? "ACTIVE" : "INACTIVE"} /> },
            { label: "Stage", value: <Badge status={t.stage} label={STAGE_LABELS[t.stage]} /> },
            { label: "Applies to", value: t.item ? <Link href={`/items/${t.item.id}`} className="text-indigo-700 hover:underline">{scope}</Link> : scope },
            { label: "Process", value: t.process ? `${t.process.code} · ${t.process.name}` : "Any" },
            { label: "Sampling", value: samplingRuleText(sampling) },
            { label: "Revision", value: `r${t.revision} · ${fmtDate(t.updatedAt)}` },
          ]} />
          {t.instructions && <p className="mt-4 whitespace-pre-line rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200">{t.instructions}</p>}
        </div>
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h3 className="mb-3 text-sm font-semibold text-slate-800">Sample size for a lot</h3>
          <SamplingCalculator fixed={sampling} />
        </div>
      </div>

      <div className="mt-4 overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3"><h3 className="text-sm font-semibold text-slate-800">Parameters</h3></div>
        <table className="w-full min-w-[760px] border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2">#</th><th className="px-3 py-2">Parameter</th><th className="px-3 py-2">Kind</th><th className="px-3 py-2">Specification</th>
              <th className="px-3 py-2">Method</th><th className="px-3 py-2">Instrument</th><th className="px-3 py-2">Class</th>
            </tr>
          </thead>
          <tbody>
            {specs.map((p, i) => (
              <tr key={p.id} className="border-t border-slate-100">
                <td className="px-3 py-2 text-slate-400">{i + 1}</td>
                <td className="px-3 py-2 font-medium text-slate-900">{p.name}</td>
                <td className="px-3 py-2 text-slate-600">{PARAM_KIND_LABELS[p.kind as ParamKindKey] ?? p.kind}</td>
                <td className="px-3 py-2 tabular-nums text-slate-700">{specText(p)}</td>
                <td className="px-3 py-2 text-slate-600">{p.method ?? "—"}</td>
                <td className="px-3 py-2 text-slate-600">{p.instrument ?? "—"}</td>
                <td className="px-3 py-2">
                  {p.isCritical ? <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold uppercase text-rose-700">Critical</span> : <span className="text-xs text-slate-500">Major</span>}
                  {!p.isRequired && <span className="ml-1 text-[10px] text-slate-400">optional</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h3 className="mb-3 text-sm font-semibold text-slate-800">Recent inspections</h3>
          {recent.length ? (
            <ul className="divide-y divide-slate-100 text-sm">
              {recent.map((q) => (
                <li key={q.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>
                    <Link href={`/quality/${q.id}`} className="font-medium text-indigo-700 hover:underline">{q.number}</Link>
                    <span className="ml-2 text-xs text-slate-500">{fmtDate(q.date)} · {q.refType} {q.refNo} · n = {q.sampleSize ?? "—"}</span>
                  </span>
                  <Badge status={q.result} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-500">
              No inspections with this template yet.{" "}
              {canInspect && t.isActive && <Link href={`/quality/new?templateId=${t.id}`} className="font-medium text-indigo-700 hover:underline">Start one</Link>}
            </p>
          )}
        </div>
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h3 className="mb-3 text-sm font-semibold text-slate-800">Revision history</h3>
          {history.length ? (
            <ol className="space-y-2 text-xs">
              {history.map((h) => (
                <li key={h.id} className="flex flex-wrap justify-between gap-2">
                  <span className="text-slate-700">{h.action}</span>
                  <span className="text-slate-400">{h.userEmail} · {fmtDateTime(h.createdAt)}</span>
                </li>
              ))}
            </ol>
          ) : <p className="text-sm text-slate-500">No history recorded.</p>}
        </div>
      </div>
    </div>
  );
}
