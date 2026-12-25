import Link from "next/link";
import { notFound } from "next/navigation";
import { CircleStop, ClipboardList, Gauge, Pencil, Wrench } from "lucide-react";
import { jobcardWhereForUser, isJobcardScopedRole, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { fmtDate, fmtDateTime, fmtMoney, todayISO } from "@/lib/format";
import { Badge, Card, PageHeader, td, th } from "@/components/ui";
import { DocActions } from "@/components/DocActions";
import { DataTable } from "@/components/DataTable";
import { AuditHistory } from "@/components/AuditHistory";
import { addDays, dayToDate, downtimeCategoryLabel, fmtDuration, fmtPct, istClockLabel, istDateTimeInput, istMidnight, MINUTE_MS, nowMs } from "@/lib/oee";
import { loadOeeReport, machineLogInclude, machineLogView, machineLogWhereForUser } from "@/server/api/oee";
import { machineDetail } from "@/server/api/machinesMaster";
import { Fact, MachineStateBadge, NumCell, OeeChip } from "@/components/oee/bits";
import { CloseDowntimeForm } from "@/components/oee/CloseDowntimeForm";
import { MachineWorkCenterForm } from "@/components/oee/RecordActions";
import { ProductionLogList } from "@/components/oee/ProductionLogList";
import { MaintenanceActions } from "./MaintenanceActions";

export const dynamic = "force-dynamic";

const btn = "inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium";
const OPEN_OPS_SHOWN = 20;

function yearsSince(day: string, today: string): string {
  const [y1, m1, d1] = day.split("-").map(Number);
  const [y2, m2, d2] = today.split("-").map(Number);
  const months = (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0);
  if (months < 1) return "less than a month";
  if (months < 12) return `${months} month${months === 1 ? "" : "s"}`;
  const years = Math.floor(months / 12);
  return `${years} year${years === 1 ? "" : "s"}`;
}

export default async function MachineDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("machines");
  const id = posInt((await params).id);
  if (!id) notFound();
  const now = nowMs();
  const machine = await machineDetail(id, prisma, now);
  if (!machine) notFound();

  const canDowntime = can(user.role, "downtime", "read");
  const canLog = can(user.role, "downtime", "write");
  const canOee = can(user.role, "oee", "read");
  const canEdit = can(user.role, "machines", "write");
  const canJobs = can(user.role, "jobcards", "read");
  const canPlanner = can(user.role, "production-planning", "read");
  const today = todayISO(new Date(now));
  const from30 = addDays(today, -29);
  const since90 = new Date(istMidnight(addDays(today, -89)));
  const workCenterId = machine.workCenter?.id ?? null;

  const jobScope = canJobs && isJobcardScopedRole(user.role) ? await jobcardWhereForUser(user) : null;
  const logScope = canDowntime ? await machineLogWhereForUser(user) : null;
  const [workCenters, stops, logs, report, ownOpenStop, openOps] = await Promise.all([
    canEdit ? prisma.workCenter.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, isActive: true } }) : Promise.resolve([]),
    canDowntime
      ? prisma.machineDowntime.findMany({
        where: {
          AND: [
            { OR: [{ machineId: id }, ...(workCenterId ? [{ machineId: null, workCenterId }] : [])] },
            { OR: [{ endAt: null }, { startAt: { gte: since90 } }] },
          ],
        },
        orderBy: { startAt: "desc" },
        take: 200,
        include: { reportedBy: { select: { name: true } } },
      })
      : Promise.resolve([]),
    logScope
      ? prisma.machineLog.findMany({
        where: { AND: [{ machineId: id, date: { gte: dayToDate(from30), lte: dayToDate(today) } }, logScope] },
        orderBy: [{ date: "desc" }, { id: "desc" }],
        take: 500,
        include: machineLogInclude,
      })
      : Promise.resolve([]),
    canOee ? loadOeeReport({ from: from30, to: today, machineId: id, workCenterId: null, shiftId: null }) : Promise.resolve(null),
    prisma.machineDowntime.findFirst({ where: { machineId: id, endAt: null }, select: { id: true } }),
    canJobs
      ? prisma.jobcardOperation.findMany({
        where: {
          machineId: id,
          status: { in: ["NOT_STARTED", "IN_PROGRESS"] },
          jobcard: { AND: [{ status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }, ...(jobScope ? [jobScope] : [])] },
        },
        orderBy: [{ plannedStart: "asc" }, { id: "asc" }],
        take: 200,
        select: {
          id: true, sequence: true, processName: true, status: true, plannedStart: true, plannedEnd: true,
          jobcard: { select: { id: true, number: true, itemDescription: true, status: true } },
        },
      })
      : Promise.resolve([]),
  ]);
  const st = machine.state;
  const maintenance = machine.maintenance;
  const openStop = st.downtimeId ? stops.find((s) => s.id === st.downtimeId) : undefined;
  // The machine's own maintenance is closed with "Maintenance done"; any other open stop keeps the round-2 close form.
  const showStopForm = openStop && canLog && !(maintenance && openStop.id === maintenance.downtimeId);
  const s = report?.summary;
  const active = machine.status === "ACTIVE";

  const stopRows = stops.map((d) => {
    const minutes = Math.round(((d.endAt?.getTime() ?? now) - d.startAt.getTime()) / MINUTE_MS);
    return {
      id: d.id,
      started: istClockLabel(d.startAt),
      categoryCell: <Badge status={d.category} label={downtimeCategoryLabel(d.category)} />,
      category: d.category,
      scope: d.machineId ? "This machine" : "Whole work centre",
      kind: d.isPlanned ? "Planned" : "Unplanned",
      duration: <NumCell>{d.endAt ? fmtDuration(minutes) : <span className="font-medium text-rose-600">open · {fmtDuration(minutes)}</span>}</NumCell>,
      durationMin: minutes,
      reason: d.reason ?? "-",
      action: d.actionTaken ?? "-",
      reportedBy: d.reportedBy?.name ?? "-",
      status: d.endAt ? "CLOSED" : "OPEN",
    };
  });

  const makeModel = [machine.make, machine.model].filter(Boolean).join(" · ");
  const subtitle = [machine.machineType, machine.department?.name, machine.workCenter ? `work centre ${machine.workCenter.code}` : null].filter(Boolean).join(" · ") || "Machine";

  return (
    <div>
      <PageHeader title={`${machine.code} · ${machine.name}`} subtitle={subtitle}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canLog && active && !openStop && (
              <Link href={`/downtime/new?machineId=${id}`} className={`${btn} bg-rose-600 text-white hover:bg-rose-700`}><CircleStop className="h-4 w-4" aria-hidden /> Report stoppage</Link>
            )}
            {/* Start needs an active machine; an open maintenance can be closed even after the machine was retired. */}
            {canLog && (active || maintenance) && (
              <MaintenanceActions machineId={id} machineCode={machine.code} openMaintenanceId={maintenance?.downtimeId ?? null}
                canStart={active && !ownOpenStop} openOperations={openOps.length} />
            )}
            {canLog && active && (
              <Link href={`/downtime/logs/new?machineId=${id}`} className={`${btn} bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50`}><ClipboardList className="h-4 w-4" aria-hidden /> Log production</Link>
            )}
            {canOee && (
              <Link href={`/oee?machineId=${id}`} className={`${btn} bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50`}><Gauge className="h-4 w-4" aria-hidden /> OEE</Link>
            )}
            {canEdit && (
              <Link href={`/machines/${id}/edit`} className={`${btn} bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50`}><Pencil className="h-4 w-4" aria-hidden /> Edit</Link>
            )}
            {canEdit && (
              <DocActions actions={[
                { label: "Retire", endpoint: `/api/machines/${id}/retire`, variant: "danger", confirm: `Retire ${machine.code}? It stays in history but takes no new stoppages or production logs.`, hidden: !active },
                { label: "Activate", endpoint: `/api/machines/${id}/activate`, variant: "success", hidden: active },
              ]} />
            )}
          </div>
        } />

      {maintenance && (
        <div role="status" data-testid="machine-maintenance-banner" className="mb-5 flex flex-wrap items-start gap-3 rounded-xl bg-sky-50 p-4 ring-1 ring-inset ring-sky-200">
          <Wrench className="mt-0.5 h-5 w-5 shrink-0 text-sky-600" aria-hidden />
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-semibold text-sky-900">
              Under planned maintenance since {istClockLabel(maintenance.since)} ({fmtDuration((now - Date.parse(maintenance.since)) / MINUTE_MS)})
            </p>
            <p className="mt-0.5 text-sky-800">
              {maintenance.reason ?? "No description"}{maintenance.reportedBy ? ` · started by ${maintenance.reportedBy}` : ""}
            </p>
            <p className="mt-1 text-xs text-sky-700">
              The planner does not schedule work on {machine.code} until the maintenance is marked done.
              {canDowntime && <> <Link href={`/downtime/${maintenance.downtimeId}`} className="font-medium underline">Open the stoppage record</Link> to record a different end time.</>}
            </p>
          </div>
        </div>
      )}

      <div className="mb-5 grid gap-4 lg:grid-cols-3">
        <Card title="Machine" className="lg:col-span-2">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Fact label="Now">
              <span className="inline-flex flex-wrap items-center gap-2">
                <MachineStateBadge state={st.state} label={st.key === "MAINTENANCE" ? "Under maintenance" : undefined} />
                {st.since && (
                  <span className="text-xs text-slate-600">
                    {canDowntime && st.downtimeId ? <Link href={`/downtime/${st.downtimeId}`} className="text-indigo-600 hover:underline">{downtimeCategoryLabel(st.category)}</Link> : downtimeCategoryLabel(st.category)}
                    {st.viaWorkCenter ? " (whole work centre)" : ""} for {fmtDuration((now - Date.parse(st.since)) / MINUTE_MS)}
                  </span>
                )}
              </span>
            </Fact>
            <Fact label="Record status"><Badge status={machine.status} /></Fact>
            <Fact label="Planner">
              {machine.availability.available ? (
                <span className="text-emerald-700">Available for planned work</span>
              ) : (
                <span className="text-rose-700">{machine.availability.reason ?? "Not available"}</span>
              )}
              {canPlanner && <Link href="/scheduling/planner" className="ml-1 text-xs text-indigo-600 hover:underline">Planner →</Link>}
            </Fact>
            <Fact label="Machine type">{machine.machineType ?? "-"}</Fact>
            <Fact label="Make · model">{makeModel || "-"}</Fact>
            <Fact label="Serial no.">{machine.serialNo ?? "-"}</Fact>
            <Fact label="Capacity">{machine.capacity ?? "-"}</Fact>
            <Fact label="Machine-hour rate">
              {machine.hourRate !== null ? (
                <span className="tabular-nums">{fmtMoney(machine.hourRate)} / hour</span>
              ) : machine.costRate.source === "WORK_CENTRE" && machine.costRate.perHour !== null ? (
                <>
                  <span className="text-slate-400">Not set</span>{" "}
                  <span className="text-xs text-slate-500">(costing uses the work centre rate, <span className="tabular-nums">{fmtMoney(machine.costRate.perHour)}</span> / hour)</span>
                </>
              ) : (
                <span className="text-slate-400">Not set</span>
              )}
            </Fact>
            <Fact label="Installed on">
              {machine.installedOn ? <>{fmtDate(machine.installedOn)} <span className="text-xs text-slate-500">({yearsSince(machine.installedOn, today)})</span></> : "-"}
            </Fact>
            <Fact label="Department">{machine.department?.name ?? "-"}</Fact>
            <Fact label="Work centre" className="sm:col-span-2">
              {canEdit ? (
                <MachineWorkCenterForm machineId={id} current={workCenterId}
                  workCenters={workCenters.map((w) => ({ id: w.id, label: `${w.code} · ${w.name}`, isActive: w.isActive }))} />
              ) : machine.workCenter ? `${machine.workCenter.code} · ${machine.workCenter.name}` : "Not assigned"}
            </Fact>
            {machine.notes && <Fact label="Notes" className="sm:col-span-2 lg:col-span-3"><span className="whitespace-pre-wrap">{machine.notes}</span></Fact>}
          </div>
          {showStopForm && openStop && (
            <div className="mt-4 rounded-lg bg-rose-50/60 p-3 ring-1 ring-inset ring-rose-200">
              <p className="mb-2 text-sm font-medium text-rose-800">
                {downtimeCategoryLabel(openStop.category)} since {istClockLabel(openStop.startAt)}{openStop.reason ? ` — ${openStop.reason}` : ""}
              </p>
              <CloseDowntimeForm id={openStop.id} category={openStop.category} startIso={openStop.startAt.toISOString()}
                nowInput={istDateTimeInput(now)} compact existingAction={openStop.actionTaken ?? ""} />
            </div>
          )}
        </Card>

        {s && report ? (
          <Card title="Last 30 days">
            <div className="flex items-baseline justify-between">
              <span className="text-3xl font-bold tabular-nums text-slate-900">{fmtPct(s.oee)}</span>
              <OeeChip value={s.oee} />
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 text-sm">
              <dt className="text-slate-500">Availability</dt><dd className="text-right tabular-nums">{fmtPct(s.availability)}</dd>
              <dt className="text-slate-500">Performance</dt><dd className="text-right tabular-nums">{fmtPct(s.performance)}</dd>
              <dt className="text-slate-500">Quality</dt><dd className="text-right tabular-nums">{fmtPct(s.quality)}</dd>
              <dt className="text-slate-500">Run / planned</dt><dd className="text-right tabular-nums">{fmtDuration(s.runMinutes)} / {fmtDuration(s.plannedMinutes)}</dd>
              <dt className="text-slate-500">Unplanned stops</dt><dd className="text-right tabular-nums">{fmtDuration(s.downtimeMinutes)}</dd>
              <dt className="text-slate-500">Breakdowns</dt><dd className="text-right tabular-nums">{report.reliability.failures}</dd>
              <dt className="text-slate-500" title="Mean time to repair">MTTR</dt><dd className="text-right tabular-nums">{fmtDuration(report.reliability.mttrMinutes)}</dd>
              <dt className="text-slate-500" title="Mean time between failures">MTBF</dt><dd className="text-right tabular-nums">{fmtDuration(report.reliability.mtbfMinutes)}</dd>
              <dt className="text-slate-500">Main loss</dt><dd className="text-right">{report.pareto[0] ? report.pareto[0].label : "—"}</dd>
            </dl>
          </Card>
        ) : (
          <Card title="Last 30 days"><p className="text-sm text-slate-500">OEE figures need access to the OEE report.</p></Card>
        )}
      </div>

      {canJobs && (
        <div className="mb-5">
          <h2 className="mb-2 text-sm font-semibold text-slate-800">
            Open operations on this machine{openOps.length ? ` · ${openOps.length}` : ""}
          </h2>
          {openOps.length === 0 ? (
            <p className="rounded-lg bg-white px-4 py-3 text-sm text-slate-500 ring-1 ring-slate-200">No open job card operation is planned on {machine.code}.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg bg-white ring-1 ring-slate-200">
              <table className="w-full border-collapse">
                <thead>
                  <tr><th className={th}>Job card</th><th className={th}>Operation</th><th className={th}>Status</th><th className={th}>Planned start</th><th className={th}>Planned end</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {openOps.slice(0, OPEN_OPS_SHOWN).map((o) => (
                    <tr key={o.id}>
                      <td className={td}>
                        <Link href={`/jobcards/${o.jobcard.id}`} className="font-medium text-indigo-700 hover:underline">{o.jobcard.number}</Link>
                        <span className="block text-xs text-slate-500">{o.jobcard.itemDescription}</span>
                      </td>
                      <td className={td}>{o.sequence} · {o.processName}</td>
                      <td className={td}><Badge status={o.status} /></td>
                      <td className={`${td} tabular-nums`}>{o.plannedStart ? fmtDateTime(o.plannedStart) : <span className="text-slate-400">Not planned</span>}</td>
                      <td className={`${td} tabular-nums`}>{o.plannedEnd ? fmtDateTime(o.plannedEnd) : "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {openOps.length > OPEN_OPS_SHOWN && (
                <p className="border-t border-slate-100 px-3 py-2 text-xs text-slate-500">Showing the first {OPEN_OPS_SHOWN} of {openOps.length} operations.</p>
              )}
            </div>
          )}
          {!machine.availability.available && openOps.length > 0 && (
            <p className="mt-2 text-xs text-amber-700">
              {machine.code} cannot take planned work right now: move these operations to another machine{canPlanner ? <> or re-plan them in the <Link href="/scheduling/planner" className="font-medium underline">planner</Link></> : ""}.
            </p>
          )}
        </div>
      )}

      {canDowntime && (
        <>
          <h2 className="mb-2 text-sm font-semibold text-slate-800">Downtime history · last 90 days</h2>
          <div className="mb-5">
            <DataTable rows={stopRows} rowHrefPattern="/downtime/" pageSize={10} exportName={`downtime-${machine.code}`} syncUrl={false}
              emptyText="No stoppage recorded for this machine in the last 90 days."
              filters={[{ key: "kind", label: "Type", options: [{ value: "Unplanned", label: "Unplanned" }, { value: "Planned", label: "Planned" }] }]}
              columns={[
                { key: "started", label: "Started" },
                { key: "categoryCell", label: "Category", exportKey: "category" },
                { key: "scope", label: "Scope" },
                { key: "duration", label: "Duration", exportKey: "durationMin" },
                { key: "reason", label: "Reason" },
                { key: "action", label: "Action taken" },
                { key: "reportedBy", label: "Reported by" },
                { key: "status", label: "Status", type: "status" },
              ]} />
          </div>
          <h2 className="mb-2 text-sm font-semibold text-slate-800">Production logs · last 30 days</h2>
          <ProductionLogList rows={logs.map(machineLogView)} pageSize={10} compact
            emptyAction={canLog && active ? { href: `/downtime/logs/new?machineId=${id}`, label: "Log production" } : undefined} />
        </>
      )}

      <AuditHistory entity="Machine" id={id} defaultOpen={false} className="mt-6" />
    </div>
  );
}
