import { CircleAlert, TriangleAlert } from "lucide-react";
import { fmtDate } from "@/lib/format";
import { cn } from "@/components/ui";
import type { ApplyRoutingPlan } from "@/server/api/routing";
import { fmtHours } from "./Stat";

export type ApplyOptions = {
  /** "auto" = BOM the jobcard is built from (else the default route); "default"; or a BOM id. */
  route: string;
  mode: "replace" | "append";
  schedule: boolean;
  /** Item whose routing is applied; "" = the jobcard's own item. */
  sourceItemId: string;
};

export const DEFAULT_APPLY_OPTIONS: ApplyOptions = { route: "auto", mode: "replace", schedule: true, sourceItemId: "" };

/** Query string of GET /jobcards/:id/apply-routing and body of the POST for the chosen options. */
export function applyQuery(o: ApplyOptions): string {
  const qs = new URLSearchParams();
  if (o.route !== "auto") qs.set("bomId", o.route === "default" ? "default" : o.route);
  if (o.mode !== "replace") qs.set("mode", o.mode);
  if (!o.schedule) qs.set("schedule", "0");
  if (o.sourceItemId) qs.set("sourceItemId", o.sourceItemId);
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export function applyBody(o: ApplyOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { mode: o.mode, schedule: o.schedule };
  if (o.route === "default") body.bomId = null;
  else if (o.route !== "auto") body.bomId = Number(o.route);
  if (o.sourceItemId) body.sourceItemId = Number(o.sourceItemId);
  return body;
}

/** Read-only preview of what applying a routing to a jobcard creates (shared by the dialog and the page). */
export function ApplyPreview({ plan, compact = false }: { plan: ApplyRoutingPlan; compact?: boolean }) {
  const src = plan.source;
  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
        <div><dt className="text-[11px] uppercase tracking-wide text-slate-500">Jobcard</dt><dd className="font-medium text-slate-900">{plan.jobcard.number}</dd></div>
        <div className="col-span-1 sm:col-span-2"><dt className="text-[11px] uppercase tracking-wide text-slate-500">Item</dt><dd className="text-slate-800">{plan.jobcard.itemCode ? `${plan.jobcard.itemCode} · ${plan.jobcard.itemName}` : plan.jobcard.itemDescription}</dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-slate-500">Qty ordered</dt><dd className="tabular-nums text-slate-800">{plan.jobcard.qtyOrdered.toLocaleString("en-IN")}</dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-slate-500">Route</dt><dd className="text-slate-800">{src ? (src.routeKind === "BOM" ? `${src.bomCode} route${src.bomDetected ? " (from the jobcard's BOM)" : ""}` : `Default route of ${src.code}`) : "-"}</dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-slate-500">Start</dt><dd className="text-slate-800">{fmtDate(plan.jobcard.startDate)}</dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-slate-500">Due</dt><dd className="text-slate-800">{fmtDate(plan.dueDate)}</dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-slate-500">Existing operations</dt><dd className="text-slate-800">{plan.existing.total}{plan.existing.started.length ? `, ${plan.existing.started.length} started` : ""}</dd></div>
      </dl>

      {plan.blockers.length > 0 && (
        <div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-inset ring-rose-200">
          <p className="flex items-center gap-1.5 font-medium"><CircleAlert className="h-4 w-4" aria-hidden="true" /> Cannot apply yet</p>
          <ul className="mt-1 list-disc pl-5">{plan.blockers.map((b) => <li key={b.message}>{b.message}</li>)}</ul>
        </div>
      )}
      {plan.warnings.length > 0 && (
        <div className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-inset ring-amber-200">
          <p className="flex items-center gap-1.5 font-medium"><TriangleAlert className="h-4 w-4" aria-hidden="true" /> Check before applying</p>
          <ul className="mt-1 list-disc pl-5">{plan.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
      )}

      {plan.operations.length > 0 ? (
        <div className={cn("overflow-x-auto rounded-lg ring-1 ring-slate-200", compact && "max-h-72 overflow-y-auto")}>
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th scope="col" className="px-2 py-1.5">Seq</th>
                <th scope="col" className="px-2 py-1.5">Operation</th>
                <th scope="col" className="px-2 py-1.5">Work center</th>
                {!compact && <th scope="col" className="px-2 py-1.5">Department</th>}
                <th scope="col" className="px-2 py-1.5 text-right">Est. hours</th>
                <th scope="col" className="px-2 py-1.5">Planned</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {plan.operations.map((op) => (
                <tr key={op.routingOperationId}>
                  <td className="px-2 py-1.5 tabular-nums text-slate-500">{op.sequence}</td>
                  <td className="px-2 py-1.5">
                    <span className="font-medium text-slate-800">{op.processName}</span>
                    <span className="block text-[11px] text-slate-500">
                      {[
                        `${op.setupMinutes} + ${op.runMinutesPerUnit} × ${plan.jobcard.qtyOrdered} min`,
                        op.isOutsourced ? `outsourced${op.vendorName ? ` to ${op.vendorName}` : ""}` : null,
                        op.inspectionRequired ? "inspection" : null,
                        op.requiresApproval ? "DH approval" : null,
                      ].filter(Boolean).join(" · ")}
                    </span>
                  </td>
                  <td className="px-2 py-1.5 text-slate-700">{op.workCenterCode ?? <span className="text-amber-700">none</span>}{op.machineName ? <span className="block text-[11px] text-slate-500">{op.machineName}</span> : null}</td>
                  {!compact && <td className="px-2 py-1.5 text-slate-700">{op.departmentName ?? "-"}</td>}
                  <td className="px-2 py-1.5 text-right tabular-nums">{fmtHours(op.estimatedHours)}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap text-slate-700">{op.plannedStart ? `${fmtDate(op.plannedStart)} – ${fmtDate(op.plannedEnd)}` : "-"}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-slate-50 text-sm">
              <tr>
                <td className="px-2 py-1.5" colSpan={compact ? 3 : 4}><span className="font-medium">{plan.operations.length} operation(s)</span>{plan.existing.alreadyApplied ? <span className="text-slate-500"> · {plan.existing.alreadyApplied} already on the jobcard</span> : null}</td>
                <td className="px-2 py-1.5 text-right font-semibold tabular-nums">{fmtHours(plan.totalHours)}</td>
                <td className={cn("px-2 py-1.5 whitespace-nowrap", plan.lateDays > 0 ? "font-medium text-rose-700" : "text-slate-700")}>
                  {plan.plannedFinish ? `finish ${fmtDate(plan.plannedFinish)}${plan.lateDays > 0 ? ` (${plan.lateDays} d late)` : ""}` : "-"}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : (
        plan.blockers.length === 0 && <p className="text-sm text-slate-500">Nothing to create.</p>
      )}
      {plan.mode === "replace" && plan.existing.removable > 0 && plan.blockers.length === 0 && (
        <p className="text-xs text-slate-500">Applying replaces the {plan.existing.removable} existing (unstarted) operation(s){plan.existing.tasksRemoved ? ` and ${plan.existing.tasksRemoved} unstarted task assignment(s)` : ""}.</p>
      )}
    </div>
  );
}
