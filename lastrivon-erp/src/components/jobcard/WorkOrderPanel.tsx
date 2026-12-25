"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleAlert, CircleCheckBig, Lock, Rocket, Route, TriangleAlert, Undo2 } from "lucide-react";
import { Badge, Button } from "../ui";
import { ReasonDialog } from "../ReasonDialog";
import { fmtDateTime, fmtQty } from "@/lib/format";
import type { WorkOrderReleaseView, WorkOrderShortage } from "@/server/api/workOrders";

/** The operations Release creates from the item's routing (view.routingOnRelease, or the answer's `routing`). */
type RoutingOnRelease = { route: string; operations: number; totalHours: number };

type Refusal = {
  message: string;
  shortages: WorkOrderShortage[];
  requirement: { id: number; number: string } | null;
  indent: { id: number; number: string } | null;
  /** Operations the refused release created from the routing; they stay on the jobcard. */
  routing: RoutingOnRelease | null;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

/** "2 operation(s) from the routing of FG-PIN (1.1 h)". */
export function routingText(r: RoutingOnRelease): string {
  return `${r.operations} operation(s) from ${r.route} (${fmtQty(r.totalHours)} h)`;
}

/** The `routing` field of a POST /jobcards/:id/release answer, or null. */
export function releaseRouting(v: unknown): RoutingOnRelease | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  return typeof r.route === "string" && typeof r.operations === "number" && r.operations > 0
    ? { route: r.route, operations: r.operations, totalHours: num(r.totalHours) }
    : null;
}

/**
 * Round 3 · B6 work-order release panel on the jobcard: release state, the material requirement
 * (or a preview of the BOM explosion against free stock), shortages, the shortage indent and the
 * Release / Unrelease actions. Release and Unrelease need the "Release work orders" right; the server
 * re-checks everything (flags, blockers, material) — this panel only explains what will happen.
 */
export function WorkOrderPanel({ view, canSeeRequirement, canSeeIndent }: {
  view: WorkOrderReleaseView;
  /** The viewer can open /material-requirements/:id. */
  canSeeRequirement: boolean;
  /** The viewer can open /requisitions/:id. */
  canSeeIndent: boolean;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<"release" | "unrelease" | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [notice, setNotice] = useState("");
  const terminal = view.status === "COMPLETED" || view.status === "CANCELLED";
  const explicit = !!view.releasedAt;
  const short = view.material.filter((l) => l.shortQty > 0.0005);

  async function post(path: "release" | "unrelease", payload: Record<string, unknown>) {
    const res = await fetch(`/api/jobcards/${view.jobcardId}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { res, data };
  }

  async function release(notes: string) {
    setRefusal(null);
    setNotice("");
    const { res, data } = await post("release", notes ? { notes } : {});
    if (!res.ok) {
      const shortages = Array.isArray(data.shortages) ? (data.shortages as WorkOrderShortage[]) : [];
      if (res.status === 409 && shortages.length) {
        // Refused for material: keep the dialog's job done and show the shortage list in the panel.
        setRefusal({
          message: String(data.error ?? "Material is short — release refused"),
          shortages,
          requirement: typeof data.materialRequirementId === "number"
            ? { id: data.materialRequirementId, number: String(data.materialRequirementNumber ?? "MR") } : null,
          indent: typeof data.requisitionId === "number"
            ? { id: data.requisitionId, number: String(data.requisitionNumber ?? "indent") } : null,
          routing: releaseRouting(data.routing),
        });
        router.refresh();
        return;
      }
      throw new Error(String(data.error ?? "Could not release the work order"));
    }
    const mr = data.materialRequirement as { number?: string } | null | undefined;
    const shortages = Array.isArray(data.shortages) ? (data.shortages as WorkOrderShortage[]) : [];
    const routing = releaseRouting(data.routing);
    setNotice(
      `Released${routing ? ` · ${routingText(routing)} created` : ""}`
      + (mr?.number ? ` · ${mr.number}, ${fmtQty(num(data.reserved))} reserved` : "")
      + (shortages.length ? ` · ${shortages.length} item(s) short` : ""),
    );
    router.refresh();
  }

  async function unrelease(reason: string) {
    setRefusal(null);
    setNotice("");
    const { res, data } = await post("unrelease", { reason });
    if (!res.ok) throw new Error(String(data.error ?? "Could not unrelease the work order"));
    setNotice("Work order unreleased — its material requirement was cancelled and the reservations freed");
    router.refresh();
  }

  const state = view.released
    ? explicit
      ? <Badge status="RELEASED" label="Released" />
      : <Badge status="IN_PROGRESS" label="Counts as released" />
    : <Badge status="DRAFT" label="Not released" />;

  const releaseMessage = [
    view.routingOnRelease
      ? `The jobcard has no operations yet: Release first creates ${routingText(view.routingOnRelease)}, with planned dates.`
      : "",
    view.bom
      ? `Raises the material requirement for ${fmtQty(view.remainingQty)} unit(s) from BOM ${view.bom.code} and reserves free stock.`
      : "No BOM is linked — the work order is released without a material requirement.",
    short.length
      ? view.flags.releaseRequiresMaterial
        ? `${short.length} material(s) are short: the release will be refused${view.flags.autoIndentOnShortage ? " and a shortage indent raised" : ""}.`
        : `${short.length} material(s) are short: the work order is released with the shortage noted${view.flags.autoIndentOnShortage ? " and a shortage indent raised" : ""}.`
      : "",
  ].filter(Boolean).join(" ");

  return (
    <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" data-testid="work-order-panel">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
        <span className="text-sm font-semibold text-slate-800">Work order release</span>
        {state}
        {view.requirement && view.requirement.status !== "CANCELLED" && (
          canSeeRequirement
            ? <Link href={`/material-requirements/${view.requirement.id}`} className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100">MR {view.requirement.number} · {view.requirement.status.replace(/_/g, " ").toLowerCase()}</Link>
            : <span className="rounded-full bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-600 ring-1 ring-slate-200">MR {view.requirement.number}</span>
        )}
        {view.indent && (
          canSeeIndent
            ? <Link href={`/requisitions/${view.indent.id}`} className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200 hover:bg-amber-100">Shortage indent {view.indent.number} · {view.indent.status.replace(/_/g, " ").toLowerCase()}</Link>
            : <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200">Shortage indent {view.indent.number}</span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {view.canRelease && !terminal && !view.released && (
            <Button size="sm" onClick={() => setDialog("release")} disabled={view.blockers.length > 0}
              title={view.blockers[0] ?? "Release the work order to the shop floor"}>
              <Rocket className="h-3.5 w-3.5" />Release
            </Button>
          )}
          {view.canRelease && explicit && !terminal && (
            <Button size="sm" variant="secondary" onClick={() => setDialog("unrelease")} disabled={!!view.unreleaseBlocker}
              title={view.unreleaseBlocker ?? "Take the release back (cancels the material requirement)"}>
              <Undo2 className="h-3.5 w-3.5" />Unrelease
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-3 p-4 text-sm">
        <p className="text-xs text-slate-500">
          {explicit
            ? `Released ${view.releasedAt ? fmtDateTime(view.releasedAt) : ""}${view.releasedBy ? ` by ${view.releasedBy}` : ""}.`
            : view.released
              ? "Work started before releases were tracked, so this jobcard counts as released."
              : view.flags.requireWorkOrderRelease
                ? "Release is required before operations or work can start."
                : "Release is optional here: it raises the material requirement and reserves stock before work starts."}
          {view.bom && <> BOM <Link href={`/boms/${view.bom.id}`} className="text-indigo-700 hover:underline">{view.bom.code}</Link> · rev {view.bom.revision}
            {view.bom.status !== "APPROVED" ? ` · ${view.bom.status.replace(/_/g, " ").toLowerCase()}` : ""}
            {!view.bom.isActive ? " · inactive alternate" : ""}
            {view.bom.fromNote ? " (from the planning note — linked on release)" : ""}.</>}
        </p>

        {!view.released && !terminal && view.routingOnRelease && (
          <p className="flex items-start gap-1.5 rounded-md bg-indigo-50 px-3 py-2 text-xs text-indigo-900 ring-1 ring-indigo-100" data-testid="release-routing">
            <Route className="mt-0.5 h-3 w-3 shrink-0" />No operations yet — Release first creates {routingText(view.routingOnRelease)}, with planned dates.
          </p>
        )}

        {!view.released && !terminal && view.blockers.length > 0 && (
          <ul className="space-y-1 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200" data-testid="release-blockers">
            {view.blockers.map((b) => (
              <li key={b} className="flex items-start gap-1.5"><Lock className="mt-0.5 h-3 w-3 shrink-0" />{b}</li>
            ))}
          </ul>
        )}

        {view.material.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-xs" data-testid="release-material">
              <caption className="mb-1 text-left text-[11px] text-slate-400">
                {view.materialPreview
                  ? `Preview for ${fmtQty(view.remainingQty)} unit(s) against free stock — nothing is reserved until release`
                  : "Material requirement of this work order"}
              </caption>
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="py-1 pr-3 font-semibold">Item</th>
                  <th className="py-1 pr-3 text-right font-semibold">Required</th>
                  {!view.materialPreview && <th className="py-1 pr-3 text-right font-semibold">Reserved</th>}
                  {!view.materialPreview && <th className="py-1 pr-3 text-right font-semibold">Issued</th>}
                  <th className="py-1 pr-3 text-right font-semibold">Free</th>
                  <th className="py-1 text-right font-semibold">Short</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {view.material.map((l) => (
                  <tr key={l.itemId} className={l.shortQty > 0.0005 ? "bg-rose-50/40" : undefined}>
                    <td className="py-1 pr-3 text-slate-700"><span className="font-medium">{l.itemCode}</span> <span className="text-slate-500">{l.itemName}</span></td>
                    <td className="py-1 pr-3 text-right tabular-nums">{fmtQty(l.requiredQty)}{l.uom ? ` ${l.uom}` : ""}</td>
                    {!view.materialPreview && <td className="py-1 pr-3 text-right tabular-nums">{fmtQty(l.reservedQty)}</td>}
                    {!view.materialPreview && <td className="py-1 pr-3 text-right tabular-nums">{fmtQty(l.issuedQty)}</td>}
                    <td className="py-1 pr-3 text-right tabular-nums text-slate-500">{l.freeQty === null ? "—" : fmtQty(l.freeQty)}</td>
                    <td className={`py-1 text-right font-semibold tabular-nums ${l.shortQty > 0.0005 ? "text-rose-700" : "text-emerald-700"}`}>{l.shortQty > 0.0005 ? fmtQty(l.shortQty) : "0"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-slate-400">{view.bom ? "The BOM has no stocked materials for the remaining quantity." : "No BOM linked — no material is planned for this work order."}</p>
        )}

        {short.length > 0 && !refusal && (
          <p className="flex items-start gap-1.5 text-xs text-rose-700"><TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {short.length} material(s) short{view.indent ? ` — shortage indent ${view.indent.number} is ${view.indent.status.replace(/_/g, " ").toLowerCase()}` : ""}.
          </p>
        )}

        {refusal && (
          <div className="space-y-1 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-800 ring-1 ring-rose-200" role="alert" data-testid="release-refused">
            <p className="flex items-start gap-1.5 font-medium"><CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />{refusal.message}</p>
            <ul className="list-disc pl-6">
              {refusal.shortages.map((s) => (
                <li key={s.itemId}>{s.itemCode} {s.itemName}: need {fmtQty(s.requiredQty)}, reserved {fmtQty(s.reservedQty)}, short {fmtQty(s.shortQty)}{s.uom ? ` ${s.uom}` : ""}</li>
              ))}
            </ul>
            {refusal.routing && <p>{routingText(refusal.routing)} were created and stay on the jobcard; the next release uses them.</p>}
            {(refusal.requirement || refusal.indent) && (
              <p>
                {refusal.requirement && canSeeRequirement && <Link href={`/material-requirements/${refusal.requirement.id}`} className="font-medium underline">{refusal.requirement.number}</Link>}
                {refusal.requirement && refusal.indent ? " · " : ""}
                {refusal.indent && (canSeeIndent
                  ? <Link href={`/requisitions/${refusal.indent.id}`} className="font-medium underline">Shortage indent {refusal.indent.number}</Link>
                  : `Shortage indent ${refusal.indent.number}`)}
              </p>
            )}
          </div>
        )}

        {notice && (
          <p className="flex items-center gap-1.5 rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-800 ring-1 ring-emerald-200" role="status">
            <CircleCheckBig className="h-3.5 w-3.5" />{notice}
          </p>
        )}
      </div>

      <ReasonDialog open={dialog === "release"} title={`Release work order ${view.number}`}
        label="Note for the shop floor (optional)" confirmLabel="Release" tone="primary" minLength={0} maxLength={500}
        message={releaseMessage} placeholder="e.g. Start with the long bars; the flange blanks come tomorrow"
        onConfirm={release} onClose={() => setDialog(null)} />
      <ReasonDialog open={dialog === "unrelease"} title={`Unrelease work order ${view.number}`}
        label="Reason (required)" confirmLabel="Unrelease" tone="danger" minLength={3} maxLength={500}
        message="The material requirement is cancelled and its reservations are freed. Allowed only before any operation starts or material is issued."
        placeholder="e.g. Customer put the order on hold — free the bars for the next lot"
        onConfirm={unrelease} onClose={() => setDialog(null)} />
    </div>
  );
}
