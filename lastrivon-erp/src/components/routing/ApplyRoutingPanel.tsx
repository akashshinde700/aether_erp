"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Play, RefreshCcw } from "lucide-react";
import { Button, Input, Select } from "@/components/ui";
import type { ApplyRoutingPlan } from "@/server/api/routing";
import { ApplyPreview, applyBody, applyQuery, type ApplyOptions } from "./ApplyPreview";
import { FormField } from "./FormField";
import { Notice } from "./Stat";
import { sendJson, warningsOf } from "./http";

type ApplyResult = { number: string; created: number; removed: number; skipped: number; totalHours: number; plannedStart: string | null; plannedFinish: string | null; lateDays: number; warnings: string[] };

/** The /routings/apply planner: choose route options, preview, apply. */
export function ApplyRoutingPanel({ jobcardId, initialPlan, initialOptions, canApply, sourceItems, canOpenJobcard }: {
  jobcardId: number;
  initialPlan: ApplyRoutingPlan;
  initialOptions: ApplyOptions;
  /** routing:write + jobcards:write + owner scope (for Project Engineers). */
  canApply: boolean;
  /** Items that have a routing (to apply another item's route). */
  sourceItems: { id: number; code: string; name: string }[];
  canOpenJobcard: boolean;
}) {
  const router = useRouter();
  const [opts, setOpts] = useState<ApplyOptions>(initialOptions);
  const [plan, setPlan] = useState<ApplyRoutingPlan>(initialPlan);
  // The options of the preview on screen: Apply sends these, so a failed refresh never applies
  // a route the planner has not seen.
  const [planOpts, setPlanOpts] = useState<ApplyOptions>(initialOptions);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ApplyResult | null>(null);
  const sourceLabel = (o: ApplyOptions) => {
    const s = sourceItems.find((x) => String(x.id) === o.sourceItemId);
    return s ? `${s.code} · ${s.name}` : "";
  };
  const [sourceText, setSourceText] = useState(() => sourceLabel(initialOptions));

  async function load(next: ApplyOptions) {
    setOpts(next);
    setLoading(true); setError("");
    try {
      setPlan(await sendJson<ApplyRoutingPlan>(`/api/jobcards/${jobcardId}/apply-routing${applyQuery(next)}`, "GET"));
      setPlanOpts(next);
      router.replace(`/routings/apply?jobcardId=${jobcardId}${applyQuery(next).replace("?", "&")}`, { scroll: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the preview");
      setOpts(planOpts);
      setSourceText(sourceLabel(planOpts));
    } finally {
      setLoading(false);
    }
  }

  function pickSource(text: string) {
    setSourceText(text);
    const code = text.split(" · ")[0]?.trim().toUpperCase();
    const hit = sourceItems.find((s) => s.code.toUpperCase() === code);
    if (!text.trim()) void load({ ...opts, sourceItemId: "", route: "auto" });
    else if (hit && String(hit.id) !== opts.sourceItemId) void load({ ...opts, sourceItemId: String(hit.id), route: "auto" });
  }

  async function apply() {
    const replacing = plan.mode === "replace" && plan.existing.removable > 0;
    const msg = replacing
      ? `Replace the ${plan.existing.removable} existing operation(s) of ${plan.jobcard.number} with ${plan.operations.length} from the routing? This cannot be undone.`
      : `Create ${plan.operations.length} operation(s) on ${plan.jobcard.number}?`;
    if (!window.confirm(msg)) return;
    setApplying(true); setError("");
    try {
      const res = await sendJson<ApplyResult>(`/api/jobcards/${jobcardId}/apply-routing`, "POST", applyBody(planOpts));
      setResult({ ...res, warnings: warningsOf(res) });
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not apply the routing");
    } finally {
      setApplying(false);
    }
  }

  if (result) {
    return (
      <div className="space-y-3">
        <Notice tone="ok">
          <p className="font-medium">Routing applied to {result.number}.</p>
          <p className="mt-0.5">
            {result.created} operation(s) created{result.removed ? `, ${result.removed} replaced` : ""}{result.skipped ? `, ${result.skipped} already present` : ""} · {result.totalHours} h estimated
            {result.plannedFinish ? ` · planned ${result.plannedStart} to ${result.plannedFinish}` : ""}{result.lateDays > 0 ? ` (${result.lateDays} day(s) after the due date)` : ""}.
          </p>
        </Notice>
        {result.warnings.length > 0 && <Notice tone="warn"><ul className="list-disc pl-5">{result.warnings.map((w) => <li key={w}>{w}</li>)}</ul></Notice>}
        <div className="flex flex-wrap gap-2">
          {canOpenJobcard && <Link href={`/jobcards/${jobcardId}`} className="inline-flex items-center rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">Open jobcard</Link>}
          <Link href="/capacity" className="inline-flex items-center rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">View capacity</Link>
          <Link href="/routings/apply" className="inline-flex items-center rounded-md px-3.5 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100">Plan another jobcard</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <FormField label="Routing of item" hint={opts.sourceItemId ? "Another item's routing" : "The jobcard's own item"}>
          <Input list="apply-source-items" value={sourceText} onChange={(e) => pickSource(e.target.value)} placeholder={plan.jobcard.itemCode ?? "Choose an item"} disabled={loading || applying} aria-label="Routing of item" />
          <datalist id="apply-source-items">
            {sourceItems.map((s) => <option key={s.id} value={`${s.code} · ${s.name}`} />)}
          </datalist>
        </FormField>
        <FormField label="Route">
          <Select value={opts.route} onChange={(e) => void load({ ...opts, route: e.target.value })} disabled={loading || applying}>
            <option value="auto">Automatic (jobcard&apos;s BOM, else default)</option>
            <option value="default">Default route</option>
            {plan.bomOptions.map((b) => <option key={b.id} value={String(b.id)} disabled={!b.hasRoute}>{b.code} route{b.hasRoute ? "" : " (none defined)"}</option>)}
          </Select>
        </FormField>
        <FormField label="Existing operations">
          <Select value={opts.mode} onChange={(e) => void load({ ...opts, mode: e.target.value === "append" ? "append" : "replace" })} disabled={loading || applying}>
            <option value="replace">Replace them</option>
            <option value="append">Keep them, add missing steps</option>
          </Select>
        </FormField>
        <label className="flex items-center gap-2 pt-5 text-sm text-slate-700">
          <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={opts.schedule} onChange={(e) => void load({ ...opts, schedule: e.target.checked })} disabled={loading || applying} />
          Plan start and end dates (from the jobcard start, not before today)
        </label>
      </div>

      <div className={loading ? "opacity-60 transition-opacity" : undefined} aria-busy={loading}>
        <ApplyPreview plan={plan} />
      </div>
      {error && <Notice tone="error">{error}</Notice>}

      <div className="flex flex-wrap items-center gap-2">
        {canApply ? (
          <Button onClick={apply} disabled={!plan.canApply || loading || applying}>
            {applying ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
            Apply routing
          </Button>
        ) : (
          <span className="text-sm text-slate-500">You can preview this plan; applying it needs routing and jobcard write access{plan.jobcard.projectEngineerId ? " as the jobcard's Project Engineer" : ""}.</span>
        )}
        {loading && <span className="flex items-center gap-1 text-xs text-slate-500"><RefreshCcw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Updating preview…</span>}
        {canOpenJobcard && <Link href={`/jobcards/${jobcardId}`} className="ml-auto text-sm font-medium text-indigo-600 hover:underline">Back to jobcard</Link>}
      </div>
    </div>
  );
}
