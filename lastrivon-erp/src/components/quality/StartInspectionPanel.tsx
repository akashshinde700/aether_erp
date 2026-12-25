import Link from "next/link";
import { ClipboardCheck } from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { isQualityStage } from "@/lib/qualityTemplates";
import { activeTemplateChoices, inspectionSourceOptions } from "@/server/api/qualityTemplates";
import { StartInspectionForm, type StartInitial } from "./StartInspectionForm";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * "Inspect with a template" on the new QC page. Prefill: ?grnId= | ?jobcardId= | ?productionBatchId=,
 * ?templateId=, ?itemId=, ?grnLineId=, ?stage= (links from GRNs, jobcards and template pages).
 */
export async function StartInspectionPanel({ user, searchParams }: { user: SessionUser; searchParams: Search }) {
  const [sources, templates] = await Promise.all([inspectionSourceOptions(user), activeTemplateChoices()]);
  const grnId = posInt(first(searchParams.grnId));
  const jobcardId = posInt(first(searchParams.jobcardId));
  const batchId = posInt(first(searchParams.productionBatchId));
  const stage = first(searchParams.stage);
  const initial: StartInitial = {
    refType: grnId ? "GRN" : jobcardId ? "JOBCARD" : batchId ? "PRODUCTION" : first(searchParams.refType) ?? null,
    sourceId: grnId ?? jobcardId ?? batchId ?? null,
    templateId: posInt(first(searchParams.templateId)),
    itemId: posInt(first(searchParams.itemId)),
    grnLineId: posInt(first(searchParams.grnLineId)),
    stage: isQualityStage(stage) ? stage : null,
  };
  return (
    <section className="mb-8 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <ClipboardCheck className="mt-0.5 h-5 w-5 text-indigo-600" aria-hidden="true" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">Inspect with a template</h2>
            <p className="text-xs text-slate-500">
              Pick the GRN, jobcard or production batch: the matching template (item, then process, category, stage default), the sample size and the
              parameter grid are prepared for you. No template? Record a free-form check below.
            </p>
          </div>
        </div>
        {can(user.role, "quality-templates", "read") && (
          <Link href="/quality-templates" className="text-xs font-medium text-indigo-700 hover:underline">Quality templates</Link>
        )}
      </div>
      {templates.length ? (
        <StartInspectionForm sources={sources} templates={templates} initial={initial} userName={user.name} />
      ) : (
        <p className="rounded-lg bg-slate-50 px-4 py-3 text-sm text-slate-600 ring-1 ring-slate-200">
          No active quality templates yet.{" "}
          {can(user.role, "quality-templates", "write")
            ? <Link href="/quality-templates/new" className="font-medium text-indigo-700 hover:underline">Create the first template</Link>
            : "Ask a manager to set up inspection templates."}
        </p>
      )}
    </section>
  );
}
