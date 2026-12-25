import Link from "next/link";
import { notFound } from "next/navigation";
import type { Prisma } from "@prisma/client";
import { Clock, IndianRupee, Layers, ListOrdered } from "lucide-react";
import { isJobcardScopedRole, jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtDate, fmtMoney } from "@/lib/format";
import { describeMask, r2, remainingHours, utilisationTone } from "@/lib/capacity";
import { loadCapacity, loadWorkCenter } from "@/server/api/routing";
import { Badge, Card, PageHeader, cn, td, th } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { Stat, fmtHours } from "@/components/routing/Stat";
import { WorkCenterForm } from "@/components/routing/WorkCenterForm";
import { MachineAssignPanel } from "@/components/routing/MachineAssignPanel";
import { WorkCenterActions } from "@/components/routing/WorkCenterActions";

export const dynamic = "force-dynamic";

const TONE_CLS = {
  empty: "bg-slate-50 text-slate-400 ring-slate-200",
  ok: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  warn: "bg-amber-50 text-amber-800 ring-amber-200",
  over: "bg-rose-100 text-rose-800 ring-rose-300",
} as const;

export default async function WorkCenterPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("routing");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id || id > 2_147_483_647) notFound();
  const wc = await loadWorkCenter(id);
  if (!wc) notFound();
  const canWrite = can(user.role, "routing", "write");
  const canReadJobcards = can(user.role, "jobcards", "read");
  const scoped = isJobcardScopedRole(user.role);
  const scope: Prisma.JobcardWhereInput = scoped ? await jobcardWhereForUser(user) : {};
  const openWhere: Prisma.JobcardOperationWhereInput = {
    workCenterId: id,
    status: { in: ["NOT_STARTED", "IN_PROGRESS"] },
    jobcard: { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } },
  };

  const [departments, machines, routeOps, queue, queueTotal, capacity, usage, shifts] = await Promise.all([
    prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.machine.findMany({
      where: { OR: [{ status: "ACTIVE" }, { workCenterId: id }] },
      select: { id: true, code: true, name: true, status: true, workCenterId: true, workCenter: { select: { code: true } }, department: { select: { name: true } } },
      orderBy: { code: "asc" },
    }),
    prisma.routingOperation.findMany({
      where: { workCenterId: id, isActive: true },
      include: { item: { select: { id: true, code: true, name: true } }, bom: { select: { id: true, code: true } } },
      orderBy: [{ item: { code: "asc" } }, { sequence: "asc" }],
      take: 200,
    }),
    canReadJobcards
      ? prisma.jobcardOperation.findMany({
          where: { ...openWhere, jobcard: { AND: [{ status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }, scope] } },
          include: { jobcard: { select: { id: true, number: true, status: true, priority: true, startDate: true, endDate: true, itemDescription: true, item: { select: { code: true } } } } },
          orderBy: [{ plannedStart: "asc" }, { jobcardId: "asc" }, { sequence: "asc" }],
          take: 100,
        })
      : Promise.resolve([]),
    prisma.jobcardOperation.count({ where: openWhere }),
    loadCapacity(user, { weeks: 6 }),
    Promise.all([
      prisma.routingOperation.count({ where: { workCenterId: id } }),
      prisma.jobcardOperation.count({ where: { workCenterId: id } }),
      prisma.machineLog.count({ where: { workCenterId: id } }),
      prisma.machineDowntime.count({ where: { workCenterId: id } }),
      prisma.shift.count({ where: { workCenterId: id } }),
    ]),
    prisma.shift.findMany({ where: { workCenterId: id }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, startTime: true, endTime: true, breakMinutes: true, daysMask: true, isActive: true } }),
  ]);

  const load = capacity.plan.rows.find((r) => r.workCenterId === id) ?? null;
  const [routingRefs, jobcardRefs, logRefs, downtimeRefs, shiftRefs] = usage;
  const deletable = routingRefs + jobcardRefs + logRefs + downtimeRefs + shiftRefs === 0;
  const usageNote = deletable ? undefined : "In use — deactivate instead of deleting";
  const routedItems = new Set(routeOps.map((o) => o.itemId)).size;
  const hiddenQueue = Math.max(0, queueTotal - queue.length);

  return (
    <div className="space-y-4">
      <PageHeader
        title={`${wc.code} · ${wc.name}`}
        subtitle={`${wc.kindLabel}${wc.departmentName ? ` · ${wc.departmentName}` : " · no department"}${wc.remarks ? ` · ${wc.remarks}` : ""}`}
        actions={
          <div className="flex flex-wrap items-start gap-2">
            <Badge status={wc.isActive ? "ACTIVE" : "INACTIVE"} />
            {canWrite && <WorkCenterActions id={wc.id} code={wc.code} isActive={wc.isActive} deletable={deletable} usageNote={usageNote} />}
          </div>
        }
      />

      {!wc.isActive && (
        <div className="rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700 ring-1 ring-inset ring-slate-200">
          This work center is inactive: it cannot be picked in routings, and routings that still use it cannot be applied to jobcards.
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Effective capacity" value={fmtHours(wc.dailyCapacityHours)} sub={`${wc.capacityHoursPerDay} h × ${wc.parallelStations} station(s) × ${wc.efficiencyPct}% per working day`} icon={<Clock className="h-4 w-4" />} />
        <Stat label="Cost per hour" value={fmtMoney(wc.costPerHour)} sub="used for routing standard cost" icon={<IndianRupee className="h-4 w-4" />} />
        <Stat label="Open load" value={fmtHours(wc.openHours)} sub={`${wc.openOps} open operation(s)`} icon={<Layers className="h-4 w-4" />} href={`/capacity#wc-${wc.id}`} />
        <Stat label="Routing steps" value={wc.routingOps} sub={`${routedItems} item(s) routed here`} icon={<ListOrdered className="h-4 w-4" />} />
      </div>

      <Card title="Load — next 6 weeks" actions={<Link href={`/capacity#wc-${wc.id}`} className="text-xs font-medium text-indigo-600 hover:underline">Open capacity plan</Link>}>
        {load ? (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              {load.cells.map((cell, i) => {
                const tone = utilisationTone(cell);
                const week = capacity.plan.weeks[i];
                return (
                  <Link key={cell.weekKey} href={`/capacity?wc=${wc.id}&bucket=${cell.weekKey}#drill`}
                    className={cn("rounded-lg px-2.5 py-2 text-xs ring-1 ring-inset hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400", TONE_CLS[tone])}
                    aria-label={`${week.label}: ${cell.requiredHours} of ${cell.availableHours} hours`}>
                    <span className="block font-medium text-slate-700">{week.label}</span>
                    <span className="mt-0.5 block tabular-nums">{cell.requiredHours} / {cell.availableHours} h</span>
                    <span className="block font-semibold tabular-nums">{cell.utilisationPct === null ? (cell.requiredHours > 0 ? "no capacity" : "—") : `${cell.utilisationPct}%`}</span>
                  </Link>
                );
              })}
            </div>
            <p className="text-xs text-slate-500">
              Working days: {load.workingDaysLabel}{capacity.holidays.length ? ` minus ${capacity.holidays.length} holiday(s)` : ""}.
              {load.pastDueHours > 0 && <> <Link href={`/capacity?wc=${wc.id}&bucket=PAST_DUE#drill`} className="font-medium text-rose-700 hover:underline">{load.pastDueHours} h past due</Link>.</>}
              {load.unscheduledHours > 0 && <> <Link href={`/capacity?wc=${wc.id}&bucket=UNSCHEDULED#drill`} className="font-medium text-amber-700 hover:underline">{load.unscheduledHours} h unscheduled</Link>.</>}
              {load.laterHours > 0 && <> {load.laterHours} h after the horizon.</>}
            </p>
          </div>
        ) : (
          <p className="text-sm text-slate-500">{wc.isActive ? "No capacity data." : "Inactive and without open work — not on the capacity plan."}</p>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
        <Card title={canWrite ? "Edit work center" : "Details"} className="xl:col-span-3">
          {canWrite ? (
            <WorkCenterForm
              mode="edit"
              workCenterId={wc.id}
              departments={wc.departmentId && !departments.some((d) => d.id === wc.departmentId) ? [...departments, { id: wc.departmentId, name: `${wc.departmentName ?? "Department"} (inactive)` }] : departments}
              initial={{
                code: wc.code,
                name: wc.name,
                departmentId: wc.departmentId ? String(wc.departmentId) : "",
                kind: wc.kind,
                capacityHoursPerDay: String(wc.capacityHoursPerDay),
                efficiencyPct: String(wc.efficiencyPct),
                costPerHour: String(wc.costPerHour),
                parallelStations: String(wc.parallelStations),
                remarks: wc.remarks ?? "",
              }}
            />
          ) : (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
              {[
                ["Code", wc.code], ["Name", wc.name], ["Kind", wc.kindLabel], ["Department", wc.departmentName ?? "-"],
                ["Hours / day", `${wc.capacityHoursPerDay} h`], ["Parallel stations", String(wc.parallelStations)], ["Efficiency", `${wc.efficiencyPct}%`],
                ["Cost / hour", fmtMoney(wc.costPerHour)], ["Remarks", wc.remarks ?? "-"],
              ].map(([k, v]) => (
                <div key={k}><dt className="text-[11px] uppercase tracking-wide text-slate-500">{k}</dt><dd className="text-slate-800">{v}</dd></div>
              ))}
            </dl>
          )}
        </Card>
        <Card title={`Machines (${wc.machines.length})`} className="xl:col-span-2">
          {canWrite ? (
            <MachineAssignPanel
              workCenterId={wc.id}
              workCenterCode={wc.code}
              machines={machines.map((m) => ({ id: m.id, code: m.code, name: m.name, status: m.status, departmentName: m.department?.name ?? null, workCenterId: m.workCenterId, workCenterCode: m.workCenter?.code ?? null }))}
            />
          ) : wc.machines.length ? (
            <ul className="divide-y divide-slate-100 text-sm">
              {wc.machines.map((m) => (
                <li key={m.id} className="flex items-center justify-between py-1.5">
                  <span><span className="font-medium text-slate-800">{m.code}</span> · {m.name}</span>
                  <Badge status={m.status} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-500">No machines assigned.</p>
          )}
          {shifts.length > 0 && (
            <div className="mt-4 border-t border-slate-100 pt-3">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Shifts of this work center</h4>
              <p className="text-xs text-slate-500">These run in addition to the plant-wide shifts.</p>
              <ul className="mt-1 space-y-0.5 text-sm text-slate-700">
                {shifts.map((s) => (
                  <li key={s.id} className={s.isActive ? undefined : "text-slate-400 line-through"}>
                    {s.code} · {s.name} — {s.startTime}–{s.endTime}{s.breakMinutes ? `, ${s.breakMinutes} min break` : ""}, {describeMask(s.daysMask)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      </div>

      <Card title={`Routing steps on this work center (${routeOps.length})`}>
        {routeOps.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th scope="col" className={th}>Item</th>
                  <th scope="col" className={th}>Route</th>
                  <th scope="col" className={th}>Seq</th>
                  <th scope="col" className={th}>Operation</th>
                  <th scope="col" className={cn(th, "text-right")}>Setup min</th>
                  <th scope="col" className={cn(th, "text-right")}>Run min / unit</th>
                  <th scope="col" className={th}>Flags</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {routeOps.map((o) => (
                  <tr key={o.id}>
                    <td className={td}>
                      <Link href={`/routings/${o.item.id}${o.bomId ? `?bomId=${o.bomId}` : ""}`} className="font-medium text-indigo-700 hover:underline">{o.item.code}</Link>
                      <span className="block text-[11px] text-slate-500">{o.item.name}</span>
                    </td>
                    <td className={td}>{o.bom ? `${o.bom.code} route` : "Default"}</td>
                    <td className={cn(td, "tabular-nums")}>{o.sequence}</td>
                    <td className={td}>{o.operationName}</td>
                    <td className={cn(td, "text-right tabular-nums")}>{Number(o.setupMinutes)}</td>
                    <td className={cn(td, "text-right tabular-nums")}>{Number(o.runMinutesPerUnit)}</td>
                    <td className={cn(td, "text-xs text-slate-500")}>{[o.isOutsourced ? "outsourced" : null, o.inspectionRequired ? "inspection" : null].filter(Boolean).join(" · ") || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-slate-500">
            No routing uses this work center yet. <Link href="/routings" className="font-medium text-indigo-600 hover:underline">Define routings</Link> and pick it for the steps it performs.
          </p>
        )}
      </Card>

      <Card title={`Open operations queue (${queueTotal})`}>
        {!canReadJobcards ? (
          <p className="text-sm text-slate-500">{queueTotal} open operation(s). Your role cannot open jobcards.</p>
        ) : queue.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th scope="col" className={th}>Jobcard</th>
                  <th scope="col" className={th}>Operation</th>
                  <th scope="col" className={th}>Status</th>
                  <th scope="col" className={th}>Priority</th>
                  <th scope="col" className={cn(th, "text-right")}>Remaining</th>
                  <th scope="col" className={th}>Planned</th>
                  <th scope="col" className={th}>Due</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {queue.map((op) => (
                  <tr key={op.id}>
                    <td className={td}>
                      <Link href={`/jobcards/${op.jobcard.id}`} className="font-medium text-indigo-700 hover:underline">{op.jobcard.number}</Link>
                      <span className="block text-[11px] text-slate-500">{op.jobcard.item?.code ?? op.jobcard.itemDescription}{op.jobcard.status !== "IN_PROGRESS" ? ` · ${op.jobcard.status.replace(/_/g, " ").toLowerCase()}` : ""}</span>
                    </td>
                    <td className={td}>{op.sequence} · {op.processName}</td>
                    <td className={td}><Badge status={op.status} /></td>
                    <td className={td}><Badge status={op.jobcard.priority} /></td>
                    <td className={cn(td, "text-right tabular-nums")}>{fmtHours(r2(remainingHours(op.estimatedHours, op.actualHours)))}</td>
                    <td className={cn(td, "whitespace-nowrap")}>{op.plannedStart ? `${fmtDate(op.plannedStart)} – ${fmtDate(op.plannedEnd)}` : "-"}</td>
                    <td className={cn(td, "whitespace-nowrap")}>{fmtDate(op.jobcard.endDate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {hiddenQueue > 0 && <p className="mt-2 text-xs text-slate-500">{hiddenQueue} more operation(s) on jobcards outside your scope{queue.length >= 100 ? " or beyond the first 100" : ""}.</p>}
          </div>
        ) : (
          <p className="text-sm text-slate-500">
            {queueTotal ? `${queueTotal} open operation(s), none on jobcards you can open.` : "Nothing queued here. Apply a routing to a jobcard to place its operations on work centers."}
          </p>
        )}
      </Card>

      <AuditHistory entity="WorkCenter" id={id} />
    </div>
  );
}
