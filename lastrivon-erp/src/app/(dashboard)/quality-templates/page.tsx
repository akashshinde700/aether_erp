import Link from "next/link";
import { FileWarning, Ruler } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { Tile } from "@/components/quality/bits";
import { QUALITY_STAGES, STAGE_LABELS, samplingRuleText } from "@/lib/qualityTemplates";
import { ncrWhereForUser } from "@/server/api/qualityTemplates";
import { qualityWhereForUser } from "@/server/api/qualitySource";

export const dynamic = "force-dynamic";

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

export default async function QualityTemplatesPage() {
  const user = await requirePageAccess("quality-templates");
  const canWrite = can(user.role, "quality-templates", "write");
  const canQuality = can(user.role, "quality", "read");
  const since = daysAgo(30);
  // KPI counts stay within the user's row scope, like the lists they link to.
  const [qcScope, ncrScope] = canQuality ? await Promise.all([qualityWhereForUser(user), ncrWhereForUser(user)]) : [{ id: -1 }, { id: -1 }];
  const [rows, recent, openNcrs] = await Promise.all([
    prisma.qualityTemplate.findMany({
      orderBy: [{ isActive: "desc" }, { stage: "asc" }, { code: "asc" }],
      include: {
        item: { select: { code: true } }, category: { select: { name: true } }, process: { select: { code: true } },
        parameters: { select: { isCritical: true } }, _count: { select: { checks: true } },
      },
    }),
    prisma.qualityCheck.groupBy({ by: ["result"], where: { AND: [qcScope, { templateId: { not: null }, date: { gte: since } }] }, _count: { _all: true } }),
    canQuality ? prisma.qualityNcr.count({ where: { AND: [ncrScope, { status: { not: "CLOSED" } }] } }) : Promise.resolve(0),
  ]);
  const data = rows.map((t) => ({
    id: t.id,
    code: t.code,
    name: t.name,
    stage: t.stage,
    stageLabel: STAGE_LABELS[t.stage],
    scope: t.item ? `Item ${t.item.code}` : t.category ? `Category ${t.category.name}` : "All items",
    scopeType: t.item ? "ITEM" : t.category ? "CATEGORY" : "GENERAL",
    process: t.process?.code ?? "",
    sampling: samplingRuleText({ samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: t.samplePercent === null ? null : Number(t.samplePercent), aqlLevel: t.aqlLevel }),
    method: t.samplingMethod,
    params: t.parameters.length,
    critical: t.parameters.filter((p) => p.isCritical).length,
    rev: `r${t.revision}`,
    checks: t._count.checks,
    status: t.isActive ? "ACTIVE" : "INACTIVE",
    updated: t.updatedAt,
  }));
  const active = rows.filter((t) => t.isActive);
  const covered = QUALITY_STAGES.filter((s) => active.some((t) => t.stage === s && !t.itemId && !t.categoryId && !t.processId));
  const count = (r: string) => recent.find((x) => x.result === r)?._count._all ?? 0;
  const decided = count("PASS") + count("FAIL");
  const link = "inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50";

  return (
    <div>
      <PageHeader title="Quality templates" subtitle="Inspection plans: parameters, limits and sampling per stage — matched to items by item, process, category or stage default"
        actions={<>
          {canQuality && <Link href="/quality-templates/ncr" className={link}><FileWarning className="h-4 w-4" aria-hidden="true" />NCRs</Link>}
          <Link href="/quality-templates/aql" className={link}><Ruler className="h-4 w-4" aria-hidden="true" />AQL tables</Link>
          {canWrite && <LinkButton href="/quality-templates/new" label="New template" />}
        </>} />
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="Active templates" value={active.length} sub={`${rows.length - active.length} inactive`} />
        <Tile label="Stage defaults" value={`${covered.length}/${QUALITY_STAGES.length}`} sub={covered.length < QUALITY_STAGES.length ? `Missing: ${QUALITY_STAGES.filter((s) => !covered.includes(s)).map((s) => STAGE_LABELS[s]).join(", ")}` : "every stage has a fallback"}
          tone={covered.length < QUALITY_STAGES.length ? "amber" : "green"} />
        <Tile label="Template inspections · 30 days" value={decided} sub={decided ? `${Math.round((count("PASS") / decided) * 100)}% passed · ${count("PENDING")} pending` : `${count("PENDING")} pending`} />
        <Tile label="Open NCRs" value={canQuality ? openNcrs : "—"} sub="open or in investigation" tone={openNcrs ? "red" : "slate"} href={canQuality ? "/quality-templates/ncr" : undefined} />
      </div>
      <DataTable rows={data} searchKeys={["code", "name", "scope", "process"]} rowHrefPattern="/quality-templates/" exportName="quality-templates"
        emptyText="No quality templates yet — create one per stage, then item- or category-specific plans where needed."
        emptyAction={canWrite ? { href: "/quality-templates/new", label: "New template" } : undefined}
        filters={[
          { key: "stage", label: "Stage", options: QUALITY_STAGES.map((s) => ({ value: s, label: STAGE_LABELS[s] })) },
          { key: "status", label: "Status", options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
          { key: "scopeType", label: "Applies to", options: [{ value: "ITEM", label: "One item" }, { value: "CATEGORY", label: "Item category" }, { value: "GENERAL", label: "All items" }] },
          { key: "method", label: "Sampling", options: [{ value: "FIXED", label: "Fixed" }, { value: "PERCENT", label: "Percent" }, { value: "FULL", label: "100%" }, { value: "AQL", label: "AQL" }] },
        ]}
        columns={[
          { key: "code", label: "Code", type: "docnum" },
          { key: "name", label: "Name", type: "strong" },
          { key: "stage", label: "Stage", type: "status", exportKey: "stageLabel" },
          { key: "scope", label: "Applies to" },
          { key: "process", label: "Process" },
          { key: "sampling", label: "Sampling" },
          { key: "params", label: "Parameters", type: "num" },
          { key: "critical", label: "Critical", type: "num" },
          { key: "rev", label: "Rev" },
          { key: "checks", label: "Inspections", type: "num" },
          { key: "status", label: "Status", type: "status" },
          { key: "updated", label: "Revised", type: "date" },
        ]} />
    </div>
  );
}
