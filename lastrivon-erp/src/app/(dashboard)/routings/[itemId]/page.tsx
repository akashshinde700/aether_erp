import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { fmtDateTime, fmtMoney } from "@/lib/format";
import { loadRouting, type RoutingDetail } from "@/server/api/routing";
import { Badge, Card, PageHeader, cn, td, th } from "@/components/ui";
import { Notice, fmtHours, fmtMinutes } from "@/components/routing/Stat";
import { RoutingEditor, type CopySource } from "@/components/routing/RoutingEditor";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function RoutingPage({ params, searchParams }: { params: Promise<{ itemId: string }>; searchParams: Promise<Search> }) {
  const user = await requirePageAccess("routing");
  const { itemId: raw } = await params;
  const sp = await searchParams;
  const itemId = posInt(raw);
  if (!itemId || itemId > 2_147_483_647) notFound();
  const canWrite = can(user.role, "routing", "write");
  const requestedBom = posInt(first(sp.bomId));
  const batch = Number(first(sp.batchQty));

  let detail: RoutingDetail | null;
  let bomNotice = "";
  try {
    detail = await loadRouting(itemId, { bomId: requestedBom, batchQty: Number.isFinite(batch) && batch > 0 ? batch : null });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    bomNotice = "That BOM does not belong to this item — showing the default route.";
    detail = await loadRouting(itemId, {});
  }
  if (!detail) notFound();
  const d = detail;
  const routeLabel = d.bom ? `${d.bom.code} route` : "Default route";

  // Masters a step still points at are loaded even when inactive, so the editor can show them
  // (marked) instead of a blank choice that the save would then refuse.
  const usedIds = (pick: (o: RoutingDetail["operations"][number]) => number | null) =>
    [...new Set(d.operations.map(pick).filter((v): v is number => v !== null))];
  const [workCenters, processes, vendors, sourceOps, usedOn] = await Promise.all([
    prisma.workCenter.findMany({
      where: { OR: [{ isActive: true }, { id: { in: usedIds((o) => o.workCenterId) } }] },
      select: { id: true, code: true, name: true, costPerHour: true, isActive: true, department: { select: { name: true } } },
      orderBy: { code: "asc" },
    }),
    prisma.process.findMany({
      where: { OR: [{ isActive: true }, { id: { in: usedIds((o) => o.processId) } }] },
      select: { id: true, code: true, name: true, isActive: true, department: { select: { name: true } } },
      orderBy: [{ sequence: "asc" }, { code: "asc" }],
    }),
    prisma.party.findMany({
      where: { OR: [{ isActive: true, type: { in: ["SUPPLIER", "BOTH"] } }, { id: { in: usedIds((o) => (o.isOutsourced ? o.vendorId : null)) } }] },
      select: { id: true, code: true, name: true, isActive: true, type: true },
      orderBy: { name: "asc" },
    }),
    canWrite
      ? prisma.routingOperation.groupBy({ by: ["itemId", "bomId"], where: { isActive: true }, _count: { _all: true } })
      : Promise.resolve([]),
    prisma.jobcardOperation.count({ where: { routingOperation: { itemId, bomId: d.bomId } } }),
  ]);

  let copySources: CopySource[] = [];
  if (canWrite && sourceOps.length) {
    const itemIds = [...new Set(sourceOps.map((s) => s.itemId))];
    const bomIds = [...new Set(sourceOps.map((s) => s.bomId).filter((v): v is number => v !== null))];
    const [items, boms] = await Promise.all([
      prisma.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
      bomIds.length ? prisma.bom.findMany({ where: { id: { in: bomIds } }, select: { id: true, code: true } }) : Promise.resolve([]),
    ]);
    copySources = items.map((it) => ({
      itemId: it.id,
      code: it.code,
      name: it.name,
      routes: sourceOps
        .filter((s) => s.itemId === it.id)
        .sort((a, b) => (a.bomId ?? 0) - (b.bomId ?? 0))
        .map((s) => ({ bomId: s.bomId, label: s.bomId ? `${boms.find((b) => b.id === s.bomId)?.code ?? "BOM"} route` : "Default route", ops: s._count._all })),
    })).filter((s) => s.routes.some((r) => !(s.itemId === itemId && r.bomId === d.bomId)));
  }

  const routeHref = (bomId: number | null) => `/routings/${itemId}${bomId ? `?bomId=${bomId}` : ""}`;
  const std = d.standard;

  return (
    <div className="space-y-4">
      <PageHeader
        title={`Routing · ${d.item.code}`}
        subtitle={`${d.item.name} · ${d.item.typeLabel}${d.item.uom ? ` · per ${d.item.uom}` : ""}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {!d.item.isActive && <Badge status="INACTIVE" label="Item inactive" />}
            {can(user.role, "items", "read") && <Link href={`/items/${d.item.id}`} className="text-sm font-medium text-indigo-600 hover:underline">Open item</Link>}
            <Link href="/routings" className="text-sm font-medium text-slate-600 hover:underline">All routings</Link>
          </div>
        }
      />

      {bomNotice && <Notice tone="warn">{bomNotice}</Notice>}
      {!d.item.routable && (
        <Notice tone="warn">
          {d.item.code} is a {d.item.typeLabel.toLowerCase()}. Routings are for finished goods and sub-assemblies, so new steps cannot be saved for it{d.operations.length ? "; you can still clear the existing ones" : ""}.
        </Notice>
      )}

      <nav aria-label="Routes of this item" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-xs font-medium text-slate-500">Route:</span>
        <RouteTab href={routeHref(null)} active={d.bomId === null} label={`Default (${d.defaultRouteOps})`} />
        {d.boms.map((b) => (
          <RouteTab key={b.id} href={routeHref(b.id)} active={d.bomId === b.id} label={`${b.code} r${b.revision} (${b.ops})`} muted={!b.isActive} />
        ))}
        <span className="text-xs text-slate-400">A BOM route replaces the default route for jobcards built from that BOM.</span>
      </nav>

      {canWrite && (d.item.routable || d.operations.length > 0) ? (
        <Card title={`${routeLabel} — operations`} actions={<span className="text-xs text-slate-500">{d.updatedAt ? `Last change ${fmtDateTime(d.updatedAt)}` : "Not saved yet"}{usedOn ? ` · used on ${usedOn} jobcard operation(s)` : ""}</span>}>
          <RoutingEditor
            key={`${d.item.id}-${d.bomId ?? "default"}`}
            itemId={d.item.id}
            itemCode={d.item.code}
            bomId={d.bomId}
            routeLabel={routeLabel}
            defaultBatchQty={d.batchQty}
            initialOps={d.operations.map((o) => ({
              id: o.id, sequence: o.sequence, operationName: o.operationName, workCenterId: o.workCenterId, processId: o.processId,
              setupMinutes: o.setupMinutes, runMinutesPerUnit: o.runMinutesPerUnit, queueMinutes: o.queueMinutes, moveMinutes: o.moveMinutes,
              isOutsourced: o.isOutsourced, vendorId: o.vendorId, outsourceRate: o.outsourceRate, inspectionRequired: o.inspectionRequired,
              instructions: o.instructions, usedOnJobcards: o.usedOnJobcards,
            }))}
            workCenters={workCenters.map((w) => ({ id: w.id, code: w.code, name: w.name, costPerHour: Number(w.costPerHour), isActive: w.isActive, departmentName: w.department?.name ?? null }))}
            processes={processes.map((p) => ({ id: p.id, code: p.code, name: p.name, departmentName: p.department?.name ?? null, isActive: p.isActive }))}
            vendors={vendors.map((v) => ({
              id: v.id, code: v.code, name: v.name,
              blockedReason: !v.isActive ? "inactive" : v.type === "CUSTOMER" ? "a customer, not a supplier" : null,
            }))}
            copySources={copySources}
          />
        </Card>
      ) : (
        <Card title={`${routeLabel} — operations`} actions={<span className="text-xs text-slate-500">Standard batch {d.batchQty}</span>}>
          {d.operations.length ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                <div><div className="text-[11px] uppercase tracking-wide text-slate-500">Standard time / unit</div><div className="font-semibold">{fmtMinutes(std.minutesPerUnit)}</div></div>
                <div><div className="text-[11px] uppercase tracking-wide text-slate-500">Standard cost / unit</div><div className="font-semibold">{fmtMoney(std.costPerUnit)}</div>{std.unpricedSteps > 0 && <div className="text-xs text-amber-700">{std.unpricedSteps} step(s) without a rate</div>}</div>
                <div><div className="text-[11px] uppercase tracking-wide text-slate-500">Batch hours</div><div className="font-semibold">{fmtHours(std.batchHours)}</div></div>
                <div><div className="text-[11px] uppercase tracking-wide text-slate-500">Lead time (batch)</div><div className="font-semibold">{fmtHours(std.leadTimeHours)}</div></div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr>
                      <th scope="col" className={th}>Seq</th>
                      <th scope="col" className={th}>Operation</th>
                      <th scope="col" className={th}>Work center</th>
                      <th scope="col" className={cn(th, "text-right")}>Setup</th>
                      <th scope="col" className={cn(th, "text-right")}>Run / unit</th>
                      <th scope="col" className={cn(th, "text-right")}>Min / unit</th>
                      <th scope="col" className={cn(th, "text-right")}>Cost / unit</th>
                      <th scope="col" className={th}>Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {d.operations.map((o) => (
                      <tr key={o.id}>
                        <td className={cn(td, "tabular-nums")}>{o.sequence}</td>
                        <td className={td}>
                          <span className="font-medium text-slate-800">{o.operationName}</span>
                          {o.process && <span className="block text-[11px] text-slate-500">{o.process.code}</span>}
                        </td>
                        <td className={td}>{o.workCenter ? `${o.workCenter.code}${o.workCenter.isActive ? "" : " (inactive)"}` : "-"}</td>
                        <td className={cn(td, "text-right tabular-nums")}>{o.setupMinutes}</td>
                        <td className={cn(td, "text-right tabular-nums")}>{o.runMinutesPerUnit}</td>
                        <td className={cn(td, "text-right tabular-nums")}>{o.standard.minutesPerUnit}</td>
                        <td className={cn(td, "text-right tabular-nums")}>{fmtMoney(o.standard.costPerUnit)}</td>
                        <td className={cn(td, "text-xs text-slate-500")}>
                          {[o.isOutsourced ? `outsourced${o.vendor ? ` to ${o.vendor.name}` : ""}` : null, o.inspectionRequired ? "inspection" : null, o.instructions].filter(Boolean).join(" · ") || "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <p className="text-sm text-slate-500">No operations defined for this route{canWrite ? "." : ". Ask a planner with routing access to define them."}</p>
          )}
        </Card>
      )}

      {d.archivedOps > 0 && (
        <p className="text-xs text-slate-500">{d.archivedOps} earlier step(s) of this route are archived because jobcards were made from them; those jobcards keep their operations.</p>
      )}
    </div>
  );
}

function RouteTab({ href, active, label, muted }: { href: string; active: boolean; label: string; muted?: boolean }) {
  return (
    <Link href={href} aria-current={active ? "page" : undefined}
      className={cn("rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
        active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50",
        muted && !active && "text-slate-400")}>
      {label}
    </Link>
  );
}
