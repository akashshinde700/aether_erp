"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ExternalLink, Play, RefreshCcw, Route, X } from "lucide-react";
import { Button, Select } from "@/components/ui";
import type { ApplyRoutingPlan } from "@/server/api/routing";
import { ApplyPreview, DEFAULT_APPLY_OPTIONS, applyBody, applyQuery, type ApplyOptions } from "./ApplyPreview";
import { sendJson } from "./http";

type ApplyResult = { created: number; removed: number; totalHours: number; plannedFinish: string | null; lateDays: number };

/**
 * Drop-in "Apply routing" button for the jobcard detail page: previews the operations the item
 * routing would create (dry run), then POSTs /api/jobcards/:id/apply-routing and refreshes.
 * Show it to roles with routing:write and jobcards:write on an open jobcard.
 */
export function ApplyRoutingButton({ jobcardId, label = "Apply routing", size = "sm", variant = "secondary" }: {
  jobcardId: number;
  label?: string;
  size?: "sm" | "md";
  variant?: "primary" | "secondary";
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<ApplyOptions>(DEFAULT_APPLY_OPTIONS);
  const [plan, setPlan] = useState<ApplyRoutingPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<string>("");
  const dialogRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);

  const load = useCallback(async (o: ApplyOptions) => {
    setLoading(true); setError("");
    try {
      setPlan(await sendJson<ApplyRoutingPlan>(`/api/jobcards/${jobcardId}/apply-routing${applyQuery(o)}`, "GET"));
    } catch (e) {
      setPlan(null);
      setError(e instanceof Error ? e.message : "Could not load the routing preview");
    } finally {
      setLoading(false);
    }
  }, [jobcardId]);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.querySelector("button")?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !applying) close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, applying, close]);

  function show() {
    setOpen(true); setDone(""); setPlan(null);
    void load(opts);
  }

  function change(patch: Partial<ApplyOptions>) {
    const next = { ...opts, ...patch };
    setOpts(next);
    void load(next);
  }

  async function apply() {
    if (!plan?.canApply) return;
    const replacing = plan.mode === "replace" && plan.existing.removable > 0;
    const msg = replacing
      ? `Replace the ${plan.existing.removable} existing operation(s) of ${plan.jobcard.number} with ${plan.operations.length} operation(s) from the routing?`
      : `Create ${plan.operations.length} operation(s) on ${plan.jobcard.number} from the routing?`;
    if (!window.confirm(msg)) return;
    setApplying(true); setError("");
    try {
      const res = await sendJson<ApplyResult>(`/api/jobcards/${jobcardId}/apply-routing`, "POST", applyBody(opts));
      setDone(`Routing applied: ${res.created} operation(s), ${res.totalHours} h${res.plannedFinish ? `, planned finish ${res.plannedFinish}` : ""}${res.lateDays > 0 ? ` (${res.lateDays} d late)` : ""}.`);
      setOpen(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not apply the routing");
    } finally {
      setApplying(false);
    }
  }

  return (
    <span ref={triggerRef} className="inline-flex flex-col items-start gap-1">
      <Button size={size} variant={variant} onClick={show}>
        <Route className="h-3.5 w-3.5" aria-hidden="true" /> {label}
      </Button>
      {done && <span role="status" className="text-xs text-emerald-700">{done}</span>}
      {open && createPortal(
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 p-0 sm:items-center sm:p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && !applying) close(); }}>
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={`apply-routing-title-${jobcardId}`} tabIndex={-1}
            className="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-t-2xl bg-white shadow-xl outline-none sm:rounded-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <h2 id={`apply-routing-title-${jobcardId}`} className="text-sm font-semibold text-slate-900">Apply routing to the jobcard</h2>
              <button type="button" onClick={close} disabled={applying} aria-label="Close" className="grid h-8 w-8 place-items-center rounded-md text-slate-500 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label className="block text-xs font-medium text-slate-600">Route
                  <Select className="mt-1" value={opts.route} onChange={(e) => change({ route: e.target.value })} disabled={loading || applying}>
                    <option value="auto">Automatic (jobcard&apos;s BOM, else default)</option>
                    <option value="default">Default route</option>
                    {(plan?.bomOptions ?? []).filter((b) => b.hasRoute).map((b) => <option key={b.id} value={String(b.id)}>{b.code} route</option>)}
                  </Select>
                </label>
                <label className="block text-xs font-medium text-slate-600">Existing operations
                  <Select className="mt-1" value={opts.mode} onChange={(e) => change({ mode: e.target.value === "append" ? "append" : "replace" })} disabled={loading || applying}>
                    <option value="replace">Replace them</option>
                    <option value="append">Keep them, add missing steps</option>
                  </Select>
                </label>
                <label className="flex items-center gap-2 pt-5 text-sm text-slate-700">
                  <input type="checkbox" className="h-4 w-4 rounded border-slate-300 text-indigo-600" checked={opts.schedule} onChange={(e) => change({ schedule: e.target.checked })} disabled={loading || applying} />
                  Plan start and end dates
                </label>
              </div>
              {loading && !plan && <p className="flex items-center gap-2 text-sm text-slate-500"><RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading preview…</p>}
              {plan && <div className={loading ? "opacity-60" : undefined}><ApplyPreview plan={plan} compact /></div>}
              {error && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-inset ring-rose-200">{error}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 px-4 py-3">
              <Button onClick={apply} disabled={!plan?.canApply || loading || applying}>
                {applying ? <RefreshCcw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
                Apply routing
              </Button>
              <Button variant="ghost" onClick={close} disabled={applying}>Cancel</Button>
              <Link href={`/routings/apply?jobcardId=${jobcardId}`} className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline">
                Open full planner <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </Link>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </span>
  );
}
