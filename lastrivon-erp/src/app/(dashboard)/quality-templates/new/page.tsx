import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { PageHeader } from "@/components/ui";
import { TemplateForm } from "@/components/quality/TemplateForm";
import { isQualityStage } from "@/lib/qualityTemplates";
import { templateFormOptions } from "../options";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function NewQualityTemplatePage({ searchParams }: { searchParams: Promise<Search> }) {
  await requirePageAccess("quality-templates", "write");
  const sp = await searchParams;
  const options = await templateFormOptions();
  // Prefill from links such as "Create a template for this" on a new inspection (?stage=&itemId=).
  const itemId = posInt(first(sp.itemId));
  const categoryId = posInt(first(sp.categoryId));
  const processId = posInt(first(sp.processId));
  const stageParam = first(sp.stage);
  const stage = isQualityStage(stageParam) ? stageParam : "INCOMING";
  const item = itemId ? options.items.find((i) => i.value === itemId) : undefined;
  const category = !item && categoryId ? options.categories.find((c) => c.value === categoryId) : undefined;
  const process = stage === "IN_PROCESS" && processId ? options.processes.find((p) => p.value === processId) : undefined;
  return (
    <div>
      <PageHeader title="New quality template" subtitle="Define the parameters, limits and sampling of an inspection plan" />
      <TemplateForm cancelHref="/quality-templates" items={options.items} categories={options.categories} processes={options.processes}
        initial={{
          code: "", name: "", stage, itemId: item?.value ?? null, categoryId: category?.value ?? null, processId: process?.value ?? null,
          samplingMethod: "FIXED", sampleSize: 5, samplePercent: null, aqlLevel: null, instructions: null, isActive: true, parameters: [],
        }} />
    </div>
  );
}
