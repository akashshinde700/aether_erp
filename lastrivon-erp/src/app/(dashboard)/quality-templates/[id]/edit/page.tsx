import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { TemplateForm } from "@/components/quality/TemplateForm";
import { paramSpecOf } from "@/server/api/qualityTemplates";
import { templateFormOptions } from "../../options";

export const dynamic = "force-dynamic";

export default async function EditQualityTemplatePage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("quality-templates", "write");
  const { id } = await params;
  const templateId = posInt(id);
  if (!templateId) notFound();
  const [t, options] = await Promise.all([
    prisma.qualityTemplate.findUnique({
      where: { id: templateId },
      include: {
        parameters: { orderBy: [{ sequence: "asc" }, { id: "asc" }] },
        item: { select: { id: true, code: true, name: true } }, process: { select: { id: true, code: true, name: true } },
      },
    }),
    templateFormOptions(),
  ]);
  if (!t) notFound();
  // Keep an inactive item / process the template already points at selectable.
  if (t.item && !options.items.some((i) => i.value === t.item!.id)) options.items.unshift({ value: t.item.id, label: `${t.item.code} · ${t.item.name}`, sub: "inactive" });
  if (t.process && !options.processes.some((p) => p.value === t.process!.id)) options.processes.unshift({ value: t.process.id, label: `${t.process.code} · ${t.process.name} (inactive)` });
  return (
    <div>
      <PageHeader title={`Edit ${t.code}`} subtitle={`Currently r${t.revision} — saving creates r${t.revision + 1}`} />
      <TemplateForm cancelHref={`/quality-templates/${t.id}`} items={options.items} categories={options.categories} processes={options.processes}
        initial={{
          id: t.id, revision: t.revision, code: t.code, name: t.name, stage: t.stage, itemId: t.itemId, categoryId: t.categoryId, processId: t.processId,
          samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: t.samplePercent === null ? null : Number(t.samplePercent), aqlLevel: t.aqlLevel,
          instructions: t.instructions, isActive: t.isActive, parameters: t.parameters.map(paramSpecOf),
        }} />
    </div>
  );
}
