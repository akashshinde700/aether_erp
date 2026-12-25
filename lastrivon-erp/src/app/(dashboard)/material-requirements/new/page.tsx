import { requirePageAccess, isJobcardScopedRole, jobcardWhereForUser } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { effectiveKind, isNettable } from "@/lib/warehouseKindMeta";
import { PageHeader } from "@/components/ui";
import { RequirementForm, type RequirementFormData } from "../_components/RequirementForm";

export const dynamic = "force-dynamic";

export default async function NewMaterialRequirementPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("material-requirements", "write");
  const sp = await searchParams;
  const one = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };

  // Work orders the user may raise a requirement for: open ones in scope; an engineer only their own.
  const scope = isJobcardScopedRole(user.role) ? await jobcardWhereForUser(user, prisma) : {};
  const ownOnly = user.role === "PROJECT_ENGINEER" ? { projectEngineerId: user.id } : {};
  const [boms, jobcards, projects, warehouses] = await Promise.all([
    prisma.bom.findMany({
      where: { isActive: true },
      orderBy: { code: "asc" },
      take: 2000,
      select: { id: true, code: true, name: true, status: true, kind: true, projectId: true, finishedItemId: true, finishedItem: { select: { code: true, name: true, uom: { select: { code: true } } } } },
    }),
    prisma.jobcard.findMany({
      where: { AND: [scope, ownOnly, { status: { notIn: ["COMPLETED", "CANCELLED"] } }] },
      orderBy: { id: "desc" },
      take: 500,
      select: { id: true, number: true, itemId: true, itemDescription: true, qtyOrdered: true, qtyProduced: true, projectId: true, bomId: true },
    }),
    prisma.project.findMany({
      where: { status: { notIn: ["CANCELLED", "COMPLETED", "ON_HOLD"] }, closedAt: null },
      orderBy: { id: "desc" },
      take: 500,
      select: { id: true, code: true, name: true },
    }),
    prisma.warehouse.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, kind: true } }),
  ]);

  const data: RequirementFormData = {
    boms: boms.map((b) => ({
      id: b.id, code: b.code, name: b.name, status: b.status, kind: b.kind, projectId: b.projectId, finishedItemId: b.finishedItemId,
      itemCode: b.finishedItem.code, itemName: b.finishedItem.name, uom: b.finishedItem.uom?.code ?? null,
    })),
    jobcards: jobcards.map((j) => ({
      id: j.id, number: j.number, itemId: j.itemId, description: j.itemDescription,
      remaining: Math.max(0, Number(j.qtyOrdered) - Number(j.qtyProduced)), projectId: j.projectId, bomId: j.bomId,
    })),
    projects,
    warehouses: warehouses.filter((w) => isNettable(effectiveKind(w))).map((w) => ({ id: w.id, code: w.code, name: w.name })),
    canIndent: can(user.role, "requisitions", "write"),
    canSeeStock: can(user.role, "stock", "read"),
  };

  // Prefill: ?jobcardId (its BOM, remaining quantity and project) or ?bomId&qty&projectId.
  const jobcard = data.jobcards.find((j) => j.id === posInt(one("jobcardId"))) ?? null;
  const bomFromJob = jobcard
    ? data.boms.find((b) => b.id === jobcard.bomId)
      ?? data.boms.find((b) => b.finishedItemId === jobcard.itemId && (b.projectId === jobcard.projectId || b.projectId === null))
    : undefined;
  const bomId = bomFromJob?.id ?? posInt(one("bomId"));
  const qtyParam = Number(one("qty"));
  const projectId = jobcard?.projectId ?? posInt(one("projectId"));

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        title="New material requirement"
        subtitle="Explode a BOM into the materials it needs, reserve what is in stock and indent the shortage"
      />
      <RequirementForm
        data={data}
        initial={{
          bomId: bomId && data.boms.some((b) => b.id === bomId) ? String(bomId) : "",
          qty: jobcard ? String(jobcard.remaining || "") : Number.isFinite(qtyParam) && qtyParam > 0 ? String(qtyParam) : "",
          jobcardId: jobcard ? String(jobcard.id) : "",
          projectId: projectId && data.projects.some((p) => p.id === projectId) ? String(projectId) : "",
        }}
      />
    </div>
  );
}
