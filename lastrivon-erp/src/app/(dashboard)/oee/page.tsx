import Link from "next/link";
import { Activity, Clock, Gauge, PackageCheck, Timer, Wrench, Zap } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { todayISO } from "@/lib/format";
import { Card, LinkButton, PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { DataTable } from "@/components/DataTable";
import { fmtDuration, fmtPct, longDayLabel, OEE_WORLD_CLASS, oeeBand, r2, type OeeGroupRow } from "@/lib/oee";
import { loadOeeReport, parseOeeFilters } from "@/server/api/oee";
import { NoteList, NumCell, OeeChip, PctCell, ShopFloorTabs } from "@/components/oee/bits";
import { OeeFilters } from "@/components/oee/OeeFilters";
import { OeeTrendChart } from "@/components/oee/OeeTrendChart";
import { ParetoBars } from "@/components/oee/ParetoBars";

export const dynamic = "force-dynamic";

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);
const num = (v: number) => r2(v).toLocaleString("en-IN");
const BAND_TONE = { green: "green", blue: "blue", amber: "amber", red: "red", slate: "slate" } as const;

function groupRows(rows: OeeGroupRow[], hrefOf?: (key: string) => string | null) {
  return rows.map((r) => ({
    id: r.key,
    label: r.label,
    href: hrefOf?.(r.key) ?? "",
    oee: <span className="block text-right"><OeeChip value={r.oee} showBand={false} /></span>,
    oeePct: fmtPct(r.oee),
    availability: <PctCell value={r.availability} />,
    performance: <PctCell value={r.performance} />,
    quality: <PctCell value={r.quality} />,
    planned: <NumCell muted={!r.plannedMinutes}>{fmtDuration(r.plannedMinutes)}</NumCell>,
    run: <NumCell muted={!r.runMinutes}>{fmtDuration(r.runMinutes)}</NumCell>,
    good: <NumCell muted={!r.totalQty}>{num(r.goodQty)} / {num(r.totalQty)}</NumCell>,
    downtime: <NumCell muted={!r.downtimeMinutes}>{r.downtimeMinutes ? fmtDuration(r.downtimeMinutes) : "—"}</NumCell>,
    breakdowns: <NumCell muted={!r.breakdowns}>{r.breakdowns}</NumCell>,
    mttr: <NumCell muted={r.mttrMinutes == null}>{fmtDuration(r.mttrMinutes)}</NumCell>,
    mtbf: <NumCell muted={r.mtbfMinutes == null}>{fmtDuration(r.mtbfMinutes)}</NumCell>,
    mainLoss: r.mainLoss ? `${r.mainLoss.label} (${fmtDuration(r.mainLoss.minutes)})` : "-",
  }));
}

const GROUP_COLUMNS = (first: string, withDowntime: boolean) => [
  { key: "label", label: first, type: "strong" as const },
  { key: "oee", label: "OEE", exportKey: "oeePct" },
  { key: "availability", label: "Availability" },
  { key: "performance", label: "Performance" },
  { key: "quality", label: "Quality" },
  { key: "planned", label: "Planned" },
  { key: "run", label: "Run" },
  { key: "good", label: "Good / total" },
  ...(withDowntime ? [
    { key: "downtime", label: "Unplanned stops" },
    { key: "breakdowns", label: "Breakdowns" },
    { key: "mttr", label: "MTTR" },
    { key: "mtbf", label: "MTBF" },
    { key: "mainLoss", label: "Main loss" },
  ] : []),
];

export default async function OeePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("oee");
  const sp = await searchParams;
  const today = todayISO();
  const filters = parseOeeFilters({ from: one(sp.from), to: one(sp.to), machineId: one(sp.machineId), workCenterId: one(sp.workCenterId), shiftId: one(sp.shiftId) }, { today });
  const [report, machines, workCenters, shifts] = await Promise.all([
    loadOeeReport(filters),
    prisma.machine.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, status: true } }),
    prisma.workCenter.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
    prisma.shift.findMany({ orderBy: [{ isActive: "desc" }, { startTime: "asc" }], select: { id: true, code: true, name: true } }),
  ]);
  const s = report.summary;
  const band = oeeBand(s.oee);
  // Day by day up to two months, week by week beyond; either can be picked.
  const group = one(sp.group);
  const weekly = group === "week" ? true : group === "day" ? false : report.days > 62;
  const groupHref = (g: "day" | "week") => {
    const qs = new URLSearchParams({ from: filters.from, to: filters.to, group: g });
    if (filters.machineId) qs.set("machineId", String(filters.machineId));
    if (filters.workCenterId) qs.set("workCenterId", String(filters.workCenterId));
    if (filters.shiftId) qs.set("shiftId", String(filters.shiftId));
    return `/oee?${qs}`;
  };
  const trend = (weekly ? report.byWeek : report.byDay).map((p) => ({
    key: p.key, label: p.label, oee: p.oee, availability: p.availability, performance: p.performance, quality: p.quality, logs: p.logs, downtimeMinutes: p.downtimeMinutes,
  }));
  const rel = report.reliability;
  const lost = Math.max(0, s.plannedMinutes - s.runMinutes);
  const canLog = can(user.role, "downtime", "write");
  const canMachines = can(user.role, "machines", "read");
  const machineHref = (key: string) => (canMachines && key.startsWith("m") ? `/machines/${key.slice(1)}` : null);
  const scope = [
    filters.machineId ? machines.find((m) => m.id === filters.machineId)?.code : null,
    filters.workCenterId ? workCenters.find((w) => w.id === filters.workCenterId)?.code : null,
    filters.shiftId ? `shift ${shifts.find((x) => x.id === filters.shiftId)?.code ?? ""}` : null,
  ].filter(Boolean).join(" · ");

  return (
    <div>
      <PageHeader title="OEE — overall equipment effectiveness"
        subtitle={`${longDayLabel(report.from)} to ${longDayLabel(report.to)} · ${report.days} day(s)${scope ? ` · ${scope}` : " · all machines"}`}
        actions={
          <>
            <LinkButton href="/oee/logs" label="Production logs" variant="secondary" />
            {canLog && <LinkButton href="/downtime/logs/new" label="Log production" />}
          </>
        } />
      <ShopFloorTabs active="oee" role={user.role} />
      <OeeFilters basePath="/oee" from={filters.from} to={filters.to} today={today}
        machineId={filters.machineId ? String(filters.machineId) : ""} workCenterId={filters.workCenterId ? String(filters.workCenterId) : ""}
        shiftId={filters.shiftId ? String(filters.shiftId) : ""}
        machines={machines.map((m) => ({ id: m.id, label: `${m.code} · ${m.name}${m.status === "RETIRED" ? " (retired)" : ""}` }))}
        workCenters={workCenters.map((w) => ({ id: w.id, label: `${w.code} · ${w.name}` }))}
        shifts={shifts.map((x) => ({ id: x.id, label: `${x.code} · ${x.name}` }))} />

      <KpiGrid cols={4} className="mb-4">
        <KpiCard label="OEE" value={fmtPct(s.oee)} sub={`${band.label}${s.oee !== null ? ` · world class is ${Math.round(OEE_WORLD_CLASS * 100)}%` : ""}`} icon={<Gauge className="h-5 w-5" />} tone={BAND_TONE[band.tone]} />
        <KpiCard label="Availability" value={fmtPct(s.availability)} sub={`run ${fmtDuration(s.runMinutes)} of ${fmtDuration(s.plannedMinutes)} planned`} icon={<Clock className="h-5 w-5" />} tone="blue" />
        <KpiCard label="Performance" value={fmtPct(s.performance)} sub={s.measuredRunMinutes ? `ideal ${fmtDuration(s.idealMinutes)} of ${fmtDuration(s.measuredRunMinutes)} run` : "no measurable run time"} icon={<Zap className="h-5 w-5" />} tone="violet" />
        <KpiCard label="Quality" value={fmtPct(s.quality)} sub={s.totalQty ? `${num(s.goodQty)} good of ${num(s.totalQty)} · ${num(s.rejectQty)} rejected` : "nothing produced"} icon={<PackageCheck className="h-5 w-5" />} tone="teal" />
      </KpiGrid>
      <KpiGrid cols={4} className="mb-5">
        <KpiCard label="Lost run time" value={fmtDuration(lost)} sub={`recorded unplanned stops ${fmtDuration(s.downtimeMinutes)}${report.unexplainedLossMinutes > 0 ? ` · ${fmtDuration(report.unexplainedLossMinutes)} unexplained` : ""}`} icon={<Timer className="h-5 w-5" />} tone="orange" />
        <KpiCard label="Breakdowns" value={rel.failures} sub={rel.openFailures ? `${rel.openFailures} still open` : `planned stops ${fmtDuration(report.plannedStops.minutes)} (${report.plannedStops.count})`} icon={<Wrench className="h-5 w-5" />} tone="red" />
        <KpiCard label="MTTR" value={fmtDuration(rel.mttrMinutes)} sub={rel.closedFailures ? `mean time to repair · ${rel.closedFailures} repaired` : "no repaired breakdown"} icon={<Activity className="h-5 w-5" />} tone="amber" />
        <KpiCard label="MTBF" value={fmtDuration(rel.mtbfMinutes)} sub={rel.failures ? "mean run time between breakdowns" : "no breakdown in this period"} icon={<Activity className="h-5 w-5" />} tone="green" />
      </KpiGrid>

      {report.notes.length > 0 && <div className="mb-5"><NoteList notes={report.notes} /></div>}

      <div className="mb-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card title={`OEE by ${weekly ? "week" : "day"}`} className="xl:col-span-2"
          actions={
            <div className="flex rounded-md text-xs ring-1 ring-slate-300" role="group" aria-label="Trend by">
              {(["day", "week"] as const).map((g, i) => (
                <Link key={g} href={groupHref(g)} aria-current={(g === "week") === weekly ? "true" : undefined}
                  className={`px-2.5 py-1 ${i === 0 ? "rounded-l-md" : "rounded-r-md"} ${(g === "week") === weekly ? "bg-slate-800 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>
                  {g === "day" ? "Day" : "Week"}
                </Link>
              ))}
            </div>
          }>
          <OeeTrendChart points={trend} metric="oee" target={OEE_WORLD_CLASS} height={240} showTable />
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
            <OeeTrendChart points={trend} metric="availability" title={`Availability · ${fmtPct(s.availability)}`} height={120} compact />
            <OeeTrendChart points={trend} metric="performance" title={`Performance · ${fmtPct(s.performance)}`} height={120} compact />
            <OeeTrendChart points={trend} metric="quality" title={`Quality · ${fmtPct(s.quality)}`} height={120} compact />
          </div>
        </Card>
        <Card title="How these numbers are worked out">
          <dl className="space-y-3 text-sm text-slate-600">
            <div>
              <dt className="font-medium text-slate-800">Availability = run time ÷ planned production time</dt>
              <dd className="tabular-nums">{num(s.runMinutes)} ÷ {num(s.plannedMinutes)} min = {fmtPct(s.availability)}</dd>
              <dd className="text-xs text-slate-500">Planned = shift − break − planned stops. Breakdowns and other unplanned stops cut run time.</dd>
            </div>
            <div>
              <dt className="font-medium text-slate-800">Performance = ideal cycle time × total count ÷ run time</dt>
              <dd className="tabular-nums">{num(s.idealMinutes)} ÷ {num(s.measuredRunMinutes)} min = {fmtPct(s.performance)}</dd>
              <dd className="text-xs text-slate-500">Each log is capped at 100 %; logs without an ideal cycle time are left out.</dd>
            </div>
            <div>
              <dt className="font-medium text-slate-800">Quality = good count ÷ total count</dt>
              <dd className="tabular-nums">{num(s.goodQty)} ÷ {num(s.totalQty)} = {fmtPct(s.quality)}</dd>
            </div>
            <div>
              <dt className="font-medium text-slate-800">OEE = availability × performance × quality</dt>
              <dd className="tabular-nums">{fmtPct(s.availability)} × {fmtPct(s.performance)} × {fmtPct(s.quality)} = <b className="text-slate-900">{fmtPct(s.oee)}</b></dd>
            </div>
            <div>
              <dt className="font-medium text-slate-800">MTTR = repair time ÷ repaired breakdowns</dt>
              <dd className="tabular-nums">{num(rel.repairMinutes)} min ÷ {rel.closedFailures} = {fmtDuration(rel.mttrMinutes)}</dd>
            </div>
            <div>
              <dt className="font-medium text-slate-800">MTBF = run time ÷ breakdowns</dt>
              <dd className="tabular-nums">{num(rel.operatingMinutes)} min ÷ {rel.failures} = {fmtDuration(rel.mtbfMinutes)}</dd>
            </div>
            <p className="border-t border-slate-100 pt-2 text-xs text-slate-500">
              Totals are summed before dividing, so a long shift weighs more than a short one. Bands: world class ≥ 85 %, typical ≥ 60 %, low ≥ 40 %.
              {report.coverage ? ` Logged ${report.coverage.loggedSlots} of ${report.coverage.expectedSlots} scheduled machine-shifts up to yesterday.` : ""}
            </p>
          </dl>
        </Card>
      </div>

      <div className="mb-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card title="Downtime Pareto — unplanned stops by cause">
          {/* A Pareto row has a fixed label column and an unwrapped total, wider than a phone card when the totals
              are long ("12 h 30 min · 45.5% · cum. 100% (12)"): it scrolls in here instead of widening the page. */}
          <div className="overflow-x-auto"><ParetoBars rows={report.pareto} /></div>
        </Card>
        <Card title="Top downtime reasons">
          {report.topReasons.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-400">No unplanned downtime recorded in this period.</p>
          ) : (
            <ol className="divide-y divide-slate-100 text-sm">
              {report.topReasons.map((r, i) => (
                <li key={`${r.category}-${r.reason}`} className="flex items-baseline justify-between gap-3 py-2">
                  <span className="min-w-0">
                    <span className="mr-1 text-xs tabular-nums text-slate-400">{i + 1}.</span>
                    <span className="font-medium text-slate-800">{r.reason}</span>
                    <span className="ml-1 text-xs text-slate-500">· {r.categoryLabel}</span>
                  </span>
                  <span className="whitespace-nowrap text-xs tabular-nums text-slate-600"><b className="text-slate-800">{fmtDuration(r.minutes)}</b> · {r.count} stop(s)</span>
                </li>
              ))}
            </ol>
          )}
          <p className="mt-2 text-xs text-slate-500"><Link href="/downtime" className="text-indigo-600 hover:underline">All stoppages →</Link></p>
        </Card>
      </div>

      <h2 className="mb-2 text-sm font-semibold text-slate-800">By machine (worst OEE first)</h2>
      <div className="mb-5">
        <DataTable rows={groupRows(report.byMachine, machineHref)} columns={GROUP_COLUMNS("Machine", true)} rowHrefKey="href" pageSize={25}
          exportName="oee-by-machine" emptyText="No production or downtime recorded for the machines in this period." syncUrl={false} pageSizeOptions={[]} />
      </div>
      {report.byWorkCenter.some((r) => r.key !== "none") && (
        <>
          <h2 className="mb-2 text-sm font-semibold text-slate-800">By work centre</h2>
          <div className="mb-5">
            <DataTable rows={groupRows(report.byWorkCenter)} columns={GROUP_COLUMNS("Work centre", true)} pageSize={25}
              exportName="oee-by-work-centre" syncUrl={false} pageSizeOptions={[]} />
          </div>
        </>
      )}
      {report.byShift.length > 0 && (
        <>
          <h2 className="mb-2 text-sm font-semibold text-slate-800">By shift</h2>
          <p className="mb-2 text-xs text-slate-500">Stoppages count in the shift whose hours they fall in; a stop across a shift change is split between the shifts.</p>
          <DataTable rows={groupRows(report.byShift)} columns={GROUP_COLUMNS("Shift", true)} pageSize={10}
            exportName="oee-by-shift" syncUrl={false} pageSizeOptions={[]} />
        </>
      )}
    </div>
  );
}
