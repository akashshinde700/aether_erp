import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, Factory, FolderKanban, IndianRupee, Info, Lock, PackageSearch, ShoppingCart } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { can, canCreateJobcard } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { canRunTransition, isRunActionable } from "@/lib/mrp";
import { Badge, Card, PageHeader, th, td } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { MrpRunStepper } from "@/components/mrp/MrpRunStepper";
import { MrpRunActions } from "@/components/mrp/MrpRunActions";
import { MrpLinesPanel } from "@/components/mrp/MrpLinesPanel";
import { MRP_RUN_STATUS_LABEL, sourceLabel } from "@/components/mrp/meta";
import { getMrpRunDetail, type MrpDocRef, type MrpLineView } from "@/server/api/mrp";
import { openableProjectHrefs } from "@/lib/projectLinkScope";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";

/** "Manual hold #1 4, SO-26-00003 2" from the planner remark "… reserved for other demand (…) — netted out of on hand". */
function reservedHolders(remarks: string | null): string {
  const m = /reserved for other demand \((.*?)\) — netted out of on hand/.exec(remarks ?? "");
  return m?.[1] ?? "";
}

export default async function MrpRunDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; late?: string }>;
}) {
  const user = await requirePageAccess("mrp");
  const { id } = await params;
  const sp = await searchParams;
  const runId = posInt(id);
  if (!runId) notFound();
  const run = await getMrpRunDetail(runId, user);
  if (!run) notFound();

  const canWrite = can(user.role, "mrp", "write");
  const canConvertPurchase = canWrite && can(user.role, "requisitions", "write");
  const canConvertMake = canWrite && canCreateJobcard(user.role);
  const editable = canWrite && isRunActionable(run.status);
  const today = todayISO();
  const stale = isRunActionable(run.status) && run.runDate < today;
  const links = {
    requisitions: can(user.role, "requisitions", "read"),
    jobcards: can(user.role, "jobcards", "read"),
    items: can(user.role, "items", "read"),
    boms: can(user.role, "boms", "read"),
    salesOrders: can(user.role, "sales-orders", "read"),
    projects: can(user.role, "pm", "read"),
  };
  // Round 3: stock held for demand outside this plan, netted out of on hand (stock read only).
  const reservedLines = run.visibility.stock ? run.lines.filter((l) => (l.reservedQty ?? 0) > 0) : [];
  const initialTab = sp.tab === "purchase" || sp.tab === "make" || sp.tab === "all"
    ? sp.tab
    : run.counts.purchaseCount > 0 ? "purchase" : run.counts.makeCount > 0 ? "make" : "all";

  const uniqueDocs = (pick: (l: MrpLineView) => MrpDocRef | null) => {
    const map = new Map<number, MrpDocRef & { lines: number }>();
    for (const l of run.lines) {
      const d = pick(l);
      if (!d) continue;
      const prev = map.get(d.id);
      map.set(d.id, { ...d, lines: (prev?.lines ?? 0) + 1 });
    }
    return [...map.values()].sort((a, b) => a.id - b.id);
  };
  const requisitions = uniqueDocs((l) => l.requisition);
  const jobcards = uniqueDocs((l) => l.jobcard);
  // A converted document links only when the viewer can open it: the page's module and the record's
  // row scope (an indent or jobcard outside a department head's or engineer's scope opens "not found").
  const requisitionHref = (docId: number) => `/requisitions/${docId}`;
  const jobcardHref = (docId: number) => `/jobcards/${docId}`;
  const openHrefs = await openableProjectHrefs(user, [...requisitions.map((r) => requisitionHref(r.id)), ...jobcards.map((j) => jobcardHref(j.id))]);
  // The lines panel takes one switch per kind: it links that kind only when every one of the run's documents of it opens.
  const panelLinks = {
    ...links,
    requisitions: links.requisitions && requisitions.every((r) => openHrefs.has(requisitionHref(r.id))),
    jobcards: links.jobcards && jobcards.every((j) => openHrefs.has(jobcardHref(j.id))),
  };
  const kitCount = run.lines.filter((l) => l.isKit && l.plannedQty > 0).length;

  const yes = (on: boolean, label: string) => (
    <li key={label} className={on ? "text-slate-800" : "text-slate-400 line-through"}>{label}</li>
  );

  return (
    <div>
      <PageHeader
        title={`MRP run ${run.number}`}
        subtitle={`Calculated ${fmtDate(run.runDate)}${run.createdBy ? ` by ${run.createdBy}` : ""} · ${run.horizonDays}-day horizon to ${fmtDate(run.horizonEnd)}`}
        actions={<MrpRunActions runId={run.id} canWrite={canWrite} canCancel={canWrite && canRunTransition(run.status, "CANCELLED")} />}
      />

      <div className="mb-4 flex flex-wrap items-center gap-4">
        <Badge status={run.status} label={MRP_RUN_STATUS_LABEL[run.status]} />
        <MrpRunStepper status={run.status} />
        {run.project && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-50 px-2.5 py-1 text-xs font-medium text-violet-800 ring-1 ring-violet-200">
            <FolderKanban className="h-3.5 w-3.5" aria-hidden />
            Project plan ·{" "}
            {links.projects ? <Link href={`/pm/projects/${run.project.id}`} className="underline">{run.project.code}</Link> : run.project.code}
          </span>
        )}
        <Link href="/mrp" className="ml-auto text-sm text-slate-500 hover:text-slate-700">← All runs</Link>
      </div>

      {run.newerRun && isRunActionable(run.status) && (
        <p className="mb-3 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            A newer plan <Link href={`/mrp/${run.newerRun.id}`} className="font-medium underline">{run.newerRun.number}</Link> exists — convert lines from it, or cancel it to keep working on this one.
          </span>
        </p>
      )}
      {stale && !run.newerRun && (
        <p className="mb-3 flex items-start gap-2 rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-800 ring-1 ring-sky-200">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>This plan was calculated on {fmtDate(run.runDate)}. Stock and orders may have changed since — re-run MRP before converting if in doubt.</span>
        </p>
      )}
      {run.status === "CANCELLED" && (
        <p className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">
          Cancelled {fmtDateTime(run.cancelledAt)}. The plan is kept for reference; documents created from it are not affected.
        </p>
      )}

      <div className="mb-4">
        <KpiGrid cols={4} className={run.visibility.money ? "xl:grid-cols-5" : ""}>
          <KpiCard label="Items planned" value={run.counts.purchaseCount + run.counts.makeCount} sub={`of ${run.counts.lineCount} items checked`} icon={<PackageSearch className="h-5 w-5" />} tone="blue" />
          <KpiCard label="Purchase lines" value={run.counts.purchaseCount} sub={`${requisitions.length} requisition(s) raised`} icon={<ShoppingCart className="h-5 w-5" />} tone="teal" />
          <KpiCard label="Make lines" value={run.counts.makeCount} sub={kitCount ? `incl. ${kitCount} kit(s) · ${jobcards.length} jobcard(s)` : `${jobcards.length} jobcard(s) created`} icon={<Factory className="h-5 w-5" />} tone="violet" />
          <KpiCard label="Late lines" value={run.counts.lateCount} sub="order date already passed" icon={<AlertTriangle className="h-5 w-5" />} tone={run.counts.lateCount ? "red" : "green"} />
          {run.visibility.money && (
            <KpiCard label="Est. purchase value" value={fmtMoney(run.counts.purchaseValue ?? 0)} sub="planned qty × rate, before GST" icon={<IndianRupee className="h-5 w-5" />} tone="amber" />
          )}
        </KpiGrid>
      </div>

      <div className="mb-4 grid gap-4 lg:grid-cols-3">
        <Card title="Parameters">
          <div className="grid grid-cols-2 gap-4 p-4 text-sm">
            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Demand</div>
              <ul className="space-y-0.5">
                {yes(run.includeSalesOrders, "Open sales orders")}
                {yes(run.includeMinStock, "Min stock")}
                {yes(run.includeForecast, "Forecasts")}
                {yes(run.demands.some((d) => d.source === "MANUAL"), "Manual lines")}
              </ul>
            </div>
            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Supply</div>
              <ul className="space-y-0.5">
                {yes(true, "Stock on hand")}
                {yes(run.includeOpenPOs, "Open POs")}
                {yes(run.includeRequisitions, "Requisitions")}
                {yes(run.includeWip, "Work in progress")}
              </ul>
            </div>
            <div className="col-span-2">
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Scope</div>
              {run.project ? (
                <p>
                  Project {links.projects ? <Link href={`/pm/projects/${run.project.id}`} className={linkCls}>{run.project.code}</Link> : run.project.code} · {run.project.name}
                  <span className="block text-xs text-slate-500">Its sales order, work orders, material requirements and manual lines; free stock plus the project&apos;s own POs, requisitions and work orders.</span>
                </p>
              ) : (
                <p>Company-wide</p>
              )}
            </div>
            <div className="col-span-2">
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Stores counted</div>
              <p>{run.warehouses ? run.warehouses.map((w) => `${w.code} · ${w.name}`).join(", ") : "All active stores"}</p>
              <p className="text-xs text-slate-500">Shop-floor, QC-hold and rejection stock and held lots are never counted.</p>
            </div>
            {run.reservedNetted !== null && run.reservedNetted > 0 && (
              <div className="col-span-2">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Reserved for other demand</div>
                <p>
                  {reservedLines.length === 1
                    ? `${fmtQty(reservedLines[0].reservedQty ?? 0)}${reservedLines[0].uom ? ` ${reservedLines[0].uom}` : ""} of ${reservedLines[0].itemCode}`
                    : `${reservedLines.length} items`}{" "}
                  — netted out of on hand
                  <a href="#reserved-stock" className={`ml-1 text-xs ${linkCls}`}>See the list</a>
                </p>
              </div>
            )}
            {run.notes && (
              <div className="col-span-2">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Notes</div>
                <p className="whitespace-pre-line text-slate-700">{run.notes}</p>
              </div>
            )}
            {run.firmedAt && (
              <p className="col-span-2 text-xs text-slate-500">Firmed {fmtDateTime(run.firmedAt)}{run.firmedBy ? ` by ${run.firmedBy}` : ""}</p>
            )}
          </div>
        </Card>

        <Card title="Created documents">
          <div className="space-y-3 p-4 text-sm">
            {requisitions.length === 0 && jobcards.length === 0 && (
              <p className="text-slate-500">Nothing converted yet. Select purchase lines to raise one requisition, or make lines to create jobcards.</p>
            )}
            {requisitions.length > 0 && (
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Purchase requisitions</div>
                <ul className="space-y-1">
                  {requisitions.map((r) => (
                    <li key={r.id} className="flex items-center justify-between gap-2">
                      {openHrefs.has(requisitionHref(r.id)) ? <Link href={requisitionHref(r.id)} className={linkCls}>{r.number}</Link> : <span>{r.number}</span>}
                      <span className="text-xs text-slate-500">{r.lines} line(s)</span>
                      <Badge status={r.status} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {jobcards.length > 0 && (
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Jobcards</div>
                <ul className="space-y-1">
                  {jobcards.map((j) => (
                    <li key={j.id} className="flex items-center justify-between gap-2">
                      {openHrefs.has(jobcardHref(j.id)) ? <Link href={jobcardHref(j.id)} className={linkCls}>{j.number}</Link> : <span>{j.number}</span>}
                      <Badge status={j.status} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Card>

        <Card title={run.warnings.length ? `Planner warnings (${run.warnings.length})` : "Planner warnings"}>
          <div className="p-4 text-sm">
            {run.warnings.length === 0 ? (
              <p className="text-slate-500">No warnings — every demand line was planned.</p>
            ) : (
              <ul className="list-disc space-y-1 pl-5 text-amber-800">
                {run.warnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            )}
          </div>
        </Card>
      </div>

      <div className="mb-4">
        <MrpLinesPanel
          runId={run.id}
          runNumber={run.number}
          lines={run.lines}
          editable={editable}
          convertBlockedBy={run.newerRun ? `A newer plan ${run.newerRun.number} exists — convert from it or cancel it first.` : null}
          canConvertPurchase={canConvertPurchase}
          canConvertMake={canConvertMake}
          showStock={run.visibility.stock}
          showMoney={run.visibility.money}
          links={panelLinks}
          initialTab={initialTab}
          initialLate={sp.late === "1"}
        />
      </div>

      {reservedLines.length > 0 && (
        <details id="reserved-stock" className="mb-4 rounded-xl bg-white shadow-sm ring-1 ring-slate-200" open={reservedLines.length <= 8}>
          <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-semibold text-slate-700">
            <Lock className="h-4 w-4 text-slate-400" aria-hidden />
            Stock reserved for other demand ({reservedLines.length})
          </summary>
          <div className="max-h-[24rem] overflow-auto border-t border-slate-100">
            <table className="w-full min-w-[640px] border-collapse">
              <thead className="sticky top-0">
                <tr>
                  <th className={th}>Item</th>
                  <th className={`${th} text-right`}>Reserved (netted)</th>
                  <th className={`${th} text-right`}>On hand for this plan</th>
                  <th className={`${th} text-right`}>Net requirement</th>
                  <th className={th}>Held by</th>
                </tr>
              </thead>
              <tbody>
                {reservedLines.map((l) => (
                  <tr key={l.id} className="border-t border-slate-100">
                    <td className={td}>
                      {links.items ? <Link href={`/items/${l.itemId}`} className={`${linkCls} font-medium`}>{l.itemCode}</Link> : <span className="font-medium text-slate-900">{l.itemCode}</span>}{" "}
                      <span className="text-xs text-slate-500">{l.itemName}</span>
                    </td>
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(l.reservedQty ?? 0)}{l.uom ? ` ${l.uom}` : ""}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(l.onHand ?? 0)}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtQty(l.netRequirement)}</td>
                    <td className={`${td} text-xs text-slate-500`}>{reservedHolders(l.remarks)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      <details className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" open={run.demands.length > 0 && run.demands.length <= 12}>
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-slate-700">Independent demand ({run.demands.length})</summary>
        <div className="max-h-[28rem] overflow-auto border-t border-slate-100">
          <table className="w-full min-w-[640px] border-collapse">
            <thead className="sticky top-0">
              <tr>
                <th className={th}>Source</th>
                <th className={th}>Reference</th>
                <th className={th}>Item</th>
                <th className={`${th} text-right`}>Qty</th>
                <th className={th}>Needed by</th>
                <th className={th}>Remarks</th>
              </tr>
            </thead>
            <tbody>
              {run.demands.length === 0 && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-sm text-slate-400">No demand in this run.</td></tr>
              )}
              {run.demands.map((d) => (
                <tr key={d.id} className="border-t border-slate-100">
                  <td className={td}><Badge status={d.source} label={sourceLabel(d.source)} /></td>
                  <td className={td}>
                    {d.salesOrderId && links.salesOrders ? <Link href={`/sales-orders/${d.salesOrderId}`} className={linkCls}>{d.sourceRef}</Link> : d.sourceRef ?? "-"}
                  </td>
                  <td className={td}><span className="font-medium text-slate-900">{d.itemCode}</span> <span className="text-xs text-slate-500">{d.itemName}</span></td>
                  <td className={`${td} text-right tabular-nums`}>{fmtQty(d.qty)}{d.uom ? ` ${d.uom}` : ""}</td>
                  <td className={`${td} whitespace-nowrap`}>{fmtDate(d.requiredDate)}</td>
                  <td className={`${td} text-xs text-slate-500`}>{d.remarks ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
