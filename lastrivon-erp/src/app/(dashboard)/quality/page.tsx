import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { qualityWhereForUser } from "@/server/api/qualitySource";
import { QualityOverview } from "@/components/quality/QualityOverview";
import { QC_DERIVED_LABELS, isGateCheck, qcDerivedStatus, type QcDerivedStatus } from "@/lib/qcGate/meta";
import { QUALITY_STAGES, STAGE_LABELS, isQualityStage } from "@/lib/qualityTemplates";

export const dynamic = "force-dynamic";

export default async function QualityPage() {
  const user = await requirePageAccess("quality");
  const where = await qualityWhereForUser(user);
  const rows = await prisma.qualityCheck.findMany({
    where, orderBy: { id: "desc" },
    include: { _count: { select: { lines: true } }, template: { select: { code: true, _count: { select: { parameters: true } } } } },
  });
  // A template inspection has no summary lines until its result is recorded; count the template's parameters instead.
  const data = rows.map((q) => ({
    id: q.id, number: q.number, date: q.date, refType: q.refType, refNo: q.refNo, inspector: q.inspector ?? "-",
    template: q.template?.code ?? "Free-form", kind: q.templateId ? "TEMPLATE" : "FREE_FORM",
    params: q.template ? q.template._count.parameters : q._count.lines, result: q.result,
    // Round 3: QC-gate stage and the derived status (pending / under inspection / disposition pending …).
    stage: isQualityStage(q.stage) ? STAGE_LABELS[q.stage] : "-", stageKey: q.stage ?? "NONE",
    status: QC_DERIVED_LABELS[qcDerivedStatus(q)], statusKey: qcDerivedStatus(q), gate: isGateCheck(q) ? "GATE" : "LEGACY",
  }));
  const derivedOptions = (Object.keys(QC_DERIVED_LABELS) as QcDerivedStatus[]).map((k) => ({ value: k, label: QC_DERIVED_LABELS[k] }));
  return (
    <div>
      <PageHeader title="Quality Checks" subtitle="Parameter-level inspections and QC-gate checks against GRNs, operations, production and dispatches"
        actions={<LinkButton href="/quality/new" label="New QC" />} />
      <QualityOverview user={user} />
      <DataTable rows={data} searchKeys={["number", "refNo", "inspector", "template"]} rowHrefPattern="/quality/" dateRangeKey="date"
        filters={[
          { key: "result", label: "Result", options: [{ value: "PENDING", label: "Pending" }, { value: "PASS", label: "Pass" }, { value: "FAIL", label: "Fail" }] },
          { key: "statusKey", label: "Status", options: derivedOptions },
          { key: "stageKey", label: "Stage", options: [...QUALITY_STAGES.map((k) => ({ value: k, label: STAGE_LABELS[k] })), { value: "NONE", label: "No stage (legacy)" }] },
          { key: "refType", label: "Against", options: [{ value: "GRN", label: "GRN" }, { value: "JOBCARD", label: "Jobcard" }, { value: "PRODUCTION", label: "Production" }, { value: "DISPATCH", label: "Dispatch" }] },
          { key: "gate", label: "Gate", options: [{ value: "GATE", label: "QC gate check" }, { value: "LEGACY", label: "Manual check" }] },
          { key: "kind", label: "Kind", options: [{ value: "TEMPLATE", label: "Template inspection" }, { value: "FREE_FORM", label: "Free-form" }] },
        ]}
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "refType", label: "Against" },
          { key: "refNo", label: "Ref no" },
          { key: "stage", label: "Stage" },
          { key: "template", label: "Template" },
          { key: "inspector", label: "Inspector" },
          { key: "params", label: "Parameters" },
          { key: "result", label: "Result", type: "status" },
          { key: "status", label: "Status" },
        ]} />
    </div>
  );
}
