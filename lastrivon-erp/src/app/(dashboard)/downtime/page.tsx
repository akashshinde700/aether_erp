import Link from "next/link";
import { CircleStop, Clock, Hammer, Wrench } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { todayISO } from "@/lib/format";
import { Badge, Card, LinkButton, PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { DataTable } from "@/components/DataTable";
import {
  addDays, downtimeCategoryLabel, DOWNTIME_CATEGORIES, downtimeMinutesByScope, fmtDuration, istClockLabel, istDateTimeInput, istMidnight,
  MINUTE_MS, nowMs, reliability,
} from "@/lib/oee";
import { machineStates } from "@/server/api/oee";
import { MachineStateBadge, NumCell, ShopFloorTabs } from "@/components/oee/bits";
import { CloseDowntimeForm } from "@/components/oee/CloseDowntimeForm";

export const dynamic = "force-dynamic";

const PERIODS = [7, 30, 90] as const;

export default async function DowntimePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("downtime");
  const sp = await searchParams;
  const canWrite = can(user.role, "downtime", "write");
  const canMachines = can(user.role, "machines", "read");
  const days = PERIODS.find((d) => String(d) === sp.days) ?? 30;
  const now = nowMs();
  const nowInput = istDateTimeInput(now);
  const today = todayISO(new Date(now));
  const since = new Date(istMidnight(addDays(today, -(days - 1))));

  const [machines, states, stops] = await Promise.all([
    prisma.machine.findMany({
      where: { status: "ACTIVE" },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, workCenter: { select: { code: true } }, department: { select: { name: true } } },
    }),
    machineStates(),
    prisma.machineDowntime.findMany({
      where: { OR: [{ endAt: null }, { startAt: { gte: since } }, { endAt: { gte: since } }] },
      orderBy: { startAt: "desc" },
      take: 1000,
      include: {
        machine: { select: { code: true, name: true } },
        workCenter: { select: { code: true, name: true } },
        reportedBy: { select: { name: true } },
        jobcard: { select: { number: true } },
      },
    }),
  ]);

  const open = stops.filter((s) => !s.endAt);
  const down = machines.filter((m) => states[m.id]?.state === "DOWN");
  const window = { start: since.getTime(), end: now };
  const unplanned = stops.filter((s) => !s.isPlanned);
  // Machine-minutes lost: overlapping stops on one machine count once, two machines down together count twice.
  const lostMinutes = downtimeMinutesByScope(
    unplanned.map((s) => ({ machineId: s.machineId, workCenterId: s.workCenterId, start: s.startAt.getTime(), end: s.endAt?.getTime() ?? null })),
    window,
    now,
  );
  const breakdowns = unplanned.filter((s) => s.category === "BREAKDOWN" && s.startAt >= since);
  const rel = reliability(breakdowns.map((b) => ({ start: b.startAt.getTime(), end: b.endAt?.getTime() ?? null })), 0);
  const openById = new Map(open.map((s) => [s.id, s]));

  const rows = stops.map((s) => {
    const end = s.endAt?.getTime() ?? now;
    const minutes = Math.round((end - s.startAt.getTime()) / MINUTE_MS);
    return {
      id: s.id,
      started: istClockLabel(s.startAt),
      startDay: istDateTimeInput(s.startAt).slice(0, 10),
      machine: s.machine ? `${s.machine.code} · ${s.machine.name}` : s.workCenter ? `${s.workCenter.code} (whole centre)` : "-",
      category: s.category,
      categoryCell: <Badge status={s.category} label={downtimeCategoryLabel(s.category)} />,
      kind: s.isPlanned ? "Planned" : "Unplanned",
      duration: <NumCell>{s.endAt ? fmtDuration(minutes) : <span className="font-medium text-rose-600">open · {fmtDuration(minutes)}</span>}</NumCell>,
      durationMin: minutes,
      reason: s.reason ?? "-",
      action: s.actionTaken ?? (s.endAt ? "-" : ""),
      reportedBy: s.reportedBy?.name ?? "-",
      jobcard: s.jobcard?.number ?? "-",
      status: s.endAt ? "CLOSED" : "OPEN",
    };
  });

  return (
    <div>
      <PageHeader title="Machine downtime"
        subtitle="Breakdowns and other stoppages as they happen. An open stoppage shows the machine as down until it is closed with the action taken."
        actions={canWrite ? (
          <>
            <LinkButton href="/downtime/logs/new" label="Log production" variant="secondary" />
            <LinkButton href="/downtime/new" label="Report stoppage" />
          </>
        ) : undefined} />
      <ShopFloorTabs active="downtime" role={user.role} />

      <KpiGrid cols={4} className="mb-5">
        <KpiCard label="Machines down now" value={down.length} sub={`of ${machines.length} active machines`} icon={<CircleStop className="h-5 w-5" />} tone={down.length ? "red" : "green"} />
        <KpiCard label="Open stoppages" value={open.length} sub={open.length ? `oldest since ${istClockLabel(open[open.length - 1].startAt)}` : "nothing open"} icon={<Clock className="h-5 w-5" />} tone={open.length ? "amber" : "slate"} />
        <KpiCard label={`Unplanned downtime · ${days} days`} value={fmtDuration(lostMinutes)} sub={`${unplanned.length} stop(s), machine time; overlaps on one machine counted once`} icon={<Hammer className="h-5 w-5" />} tone="orange" />
        <KpiCard label={`Breakdowns · ${days} days`} value={breakdowns.length} sub={rel.mttrMinutes !== null ? `MTTR ${fmtDuration(rel.mttrMinutes)} (mean time to repair)` : "no closed breakdown"} icon={<Wrench className="h-5 w-5" />} tone="violet" />
      </KpiGrid>

      <Card title="Machine status" className="mb-5"
        actions={<span className="text-xs text-slate-500">Tap a machine to report a stoppage{canWrite ? " or close one" : ""}</span>}>
        {machines.length === 0 ? (
          <p className="py-4 text-center text-sm text-slate-500">No active machines. {canMachines ? <Link href="/machines/new" className="text-indigo-600 hover:underline">Add one</Link> : null}</p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {machines.map((m) => {
              const st = states[m.id] ?? { state: "RUNNING" as const, downtimeId: null, since: null, category: null, reason: null, viaWorkCenter: false };
              const stop = st.downtimeId ? openById.get(st.downtimeId) : undefined;
              const href = canMachines ? `/machines/${m.id}` : canWrite ? `/downtime/new?machineId=${m.id}` : undefined;
              return (
                <li key={m.id} className={`rounded-lg p-3 ring-1 ring-inset ${st.state === "DOWN" ? "bg-rose-50/60 ring-rose-200" : st.state === "PLANNED_STOP" ? "bg-sky-50/60 ring-sky-200" : "bg-white ring-slate-200"}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      {href ? <Link href={href} className="font-semibold text-slate-900 hover:underline">{m.code}</Link> : <span className="font-semibold text-slate-900">{m.code}</span>}
                      <div className="truncate text-xs text-slate-500">{m.name}{m.workCenter ? ` · ${m.workCenter.code}` : ""}</div>
                    </div>
                    <MachineStateBadge state={st.state} />
                  </div>
                  {st.state !== "RUNNING" && st.since && (
                    <p className="mt-2 text-xs text-slate-700">
                      <Link href={`/downtime/${st.downtimeId}`} className="font-medium hover:underline">{downtimeCategoryLabel(st.category)}</Link>
                      {st.viaWorkCenter ? " (whole work centre)" : ""} since {istClockLabel(st.since)} · {fmtDuration((now - Date.parse(st.since)) / MINUTE_MS)}
                      {st.reason ? <span className="block text-slate-500">{st.reason}</span> : null}
                    </p>
                  )}
                  {canWrite && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {stop ? (
                        <CloseDowntimeForm id={stop.id} category={stop.category} startIso={stop.startAt.toISOString()} nowInput={nowInput} compact existingAction={stop.actionTaken ?? ""} />
                      ) : (
                        <Link href={`/downtime/new?machineId=${m.id}`} className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1.5 text-xs font-medium text-rose-700 ring-1 ring-rose-200 hover:bg-rose-50">
                          <CircleStop className="h-3.5 w-3.5" aria-hidden /> Report stoppage
                        </Link>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-800">Stoppages · last {days} days (and every open one)</h2>
        <div className="flex gap-1" role="group" aria-label="Period">
          {PERIODS.map((d) => (
            <Link key={d} href={`/downtime?days=${d}`} aria-current={d === days ? "page" : undefined}
              className={`rounded-full px-2.5 py-1 text-xs ${d === days ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>{d} days</Link>
          ))}
        </div>
      </div>
      <DataTable rows={rows} rowHrefPattern="/downtime/" exportName="downtime" pageSize={25} dateRangeKey="startDay"
        searchKeys={["machine", "reason", "action", "reportedBy", "jobcard", "started"]}
        filters={[
          { key: "status", label: "Status", options: [{ value: "OPEN", label: "Open" }, { value: "CLOSED", label: "Closed" }] },
          { key: "category", label: "Category", options: DOWNTIME_CATEGORIES.map((c) => ({ value: c.key, label: c.label })) },
          { key: "kind", label: "Planned", options: [{ value: "Unplanned", label: "Unplanned" }, { value: "Planned", label: "Planned" }] },
        ]}
        emptyText="No stoppages recorded in this period."
        emptyAction={canWrite ? { href: "/downtime/new", label: "Report a stoppage" } : undefined}
        columns={[
          { key: "started", label: "Started" },
          { key: "machine", label: "Machine", type: "strong" },
          { key: "categoryCell", label: "Category", exportKey: "category" },
          { key: "kind", label: "Type" },
          { key: "duration", label: "Duration", exportKey: "durationMin" },
          { key: "reason", label: "Reason" },
          { key: "action", label: "Action taken" },
          { key: "reportedBy", label: "Reported by" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
