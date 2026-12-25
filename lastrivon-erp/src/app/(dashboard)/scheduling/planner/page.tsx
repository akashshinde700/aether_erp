import Link from "next/link";
import { CalendarClock, CalendarRange, ChartGantt, CircleAlert, Factory, Lock, TriangleAlert, Wrench } from "lucide-react";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { todayISO } from "@/lib/format";
import { DEFAULT_HORIZON_DAYS, MAX_LOAD_DAYS, addDayKey, fmtIstDateTime, fmtIstDay, istMidnightMs, loadTone } from "@/lib/scheduler";
import { plannerBoard, resolveLoadRange, type LoadRow } from "@/server/api/planner";
import { Badge, Card, LinkButton, PageHeader, cn, td, th } from "@/components/ui";
import { Notice, Stat, fmtHours } from "./plannerUi";
import { AutoRefresh } from "./AutoRefresh";
import { PlannerWorkbench } from "./PlannerWorkbench";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const DAY_CHOICES = [7, 14, 28, 42, MAX_LOAD_DAYS];

const CELL_TONE = {
  none: "bg-slate-50 text-slate-300",
  empty: "bg-white text-slate-400",
  ok: "bg-emerald-50 text-emerald-900",
  warn: "bg-amber-50 text-amber-900",
  over: "bg-rose-100 text-rose-900 font-semibold",
} as const;

const hoursLabel = (h: number | null) => (h === null ? "∞" : h.toLocaleString("en-IN", { maximumFractionDigits: 1 }));

/** Finite-capacity production planner: load per machine and work centre, preview, commit and manual moves. */
export default async function ProductionPlannerPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("production-planning");
  const sp = await searchParams;
  const canWrite = can(user.role, "production-planning", "write");
  const today = todayISO();

  const daysRaw = Number(first(sp.days));
  const days = DAY_CHOICES.includes(daysRaw) ? daysRaw : 14;
  let fromDay = first(sp.from) ?? today;
  let rangeNotice: string | null = null;
  try {
    fromDay = resolveLoadRange({ from: fromDay, days }).fromDay;
  } catch (error) {
    rangeNotice = `${error instanceof Error ? error.message : "Invalid range"} — showing the next ${days} days from today instead.`;
    fromDay = today;
  }
  const { load, candidates, committed, machines, activeWorkCenters } = await plannerBoard(user, { from: fromDay, days });

  const stopped = load.rows.filter((r) => r.state !== "AVAILABLE");
  const hiddenBookings = load.bookings.filter((b) => b.hidden).length;
  const holidays = load.days.filter((d) => d.holiday);
  const totalAvail = load.rows.filter((r) => r.kind === "MACHINE").reduce((s, r) => s + (r.availableHours ?? 0), 0);
  const totalBooked = load.rows.filter((r) => r.kind === "MACHINE").reduce((s, r) => s + r.bookedHours, 0);
  const prevFrom = addDayKey(load.from, -days);
  const nextFrom = addDayKey(load.from, days);
  const noResources = machines.length === 0 && activeWorkCenters === 0;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Production planner"
        subtitle="Finite-capacity schedule: operations are placed on machine and work-centre calendars (shifts, holidays, planned downtime), one job at a time per machine. Committed schedules are protected from routing re-plans."
        actions={
          <div className="flex flex-wrap gap-2">
            <AutoRefresh />
            <LinkButton href="/scheduling" label="Scheduling board" variant="secondary" />
            <LinkButton href="/capacity" label="Capacity (rough-cut)" variant="secondary" />
          </div>
        }
      />

      {rangeNotice && <Notice tone="warn">{rangeNotice}</Notice>}
      {noResources && (
        <Card title="No machines or work centres yet">
          <p className="text-sm text-slate-600">
            The planner books operations on machines and work centres. Without them every operation runs on the plant calendar with unlimited capacity.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <LinkButton href="/work-centers/new" label="Add a work centre" />
            <LinkButton href="/machines" label="Machines" variant="secondary" />
            <LinkButton href="/shifts" label="Shifts and holidays" variant="secondary" />
          </div>
        </Card>
      )}

      <section aria-label="Planner summary" className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Committed jobcards" value={load.committedJobcards} icon={<Lock className="h-4 w-4" />} sub="finite schedule locked" tone="indigo" />
        <Stat label="Late against due date" value={load.lateJobcards.length} icon={<TriangleAlert className="h-4 w-4" />} tone={load.lateJobcards.length ? "rose" : "emerald"}
          sub={load.lateJobcards.length ? "planned finish after the end date" : "all committed work on time"} />
        <Stat label="Unplanned operations" value={load.unplanned.operations} icon={<CalendarClock className="h-4 w-4" />} tone={load.unplanned.operations || load.overdue.operations ? "amber" : "slate"}
          sub={`${load.unplanned.jobcards} jobcard(s) to preview${load.overdue.operations ? ` · ${load.overdue.operations} committed op(s) past their slot, not started` : ""}`} />
        <Stat label="Machine load" value={totalAvail ? `${Math.round((totalBooked / totalAvail) * 100)}%` : "—"} icon={<Factory className="h-4 w-4" />}
          sub={`${fmtHours(totalBooked)} of ${fmtHours(totalAvail)} in range`} />
        <Stat label="Down or unavailable" value={stopped.length} icon={<Wrench className="h-4 w-4" />} tone={stopped.length ? "rose" : "emerald"}
          sub={stopped.length ? "refused by the scheduler" : "every resource can be planned"} href={stopped.length ? "#stopped" : undefined} />
      </section>

      <PlannerWorkbench canWrite={canWrite} candidates={candidates} committed={committed} machines={machines} today={today} defaultHorizon={DEFAULT_HORIZON_DAYS} />

      <Card
        title={`Load by resource · ${fmtIstDay(istMidnightMs(load.from))} to ${fmtIstDay(istMidnightMs(load.to))}`}
        actions={
          <form method="get" className="flex flex-wrap items-center gap-2 text-xs" aria-label="Load range">
            <Link href={`?from=${prevFrom}&days=${days}`} className="rounded px-2 py-1 text-slate-600 ring-1 ring-slate-300 hover:bg-slate-50">← Earlier</Link>
            <label className="flex items-center gap-1 text-slate-600">
              From
              <input type="date" name="from" defaultValue={load.from} className="rounded border border-slate-300 px-1.5 py-1 text-xs" />
            </label>
            <label className="flex items-center gap-1 text-slate-600">
              Days
              <select name="days" defaultValue={String(days)} className="rounded border border-slate-300 px-1.5 py-1 text-xs">
                {DAY_CHOICES.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
            <button type="submit" className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2 py-1 font-medium text-white hover:bg-indigo-700">
              <CalendarRange className="h-3 w-3" aria-hidden="true" /> Show
            </button>
            <Link href={`?from=${nextFrom}&days=${days}`} className="rounded px-2 py-1 text-slate-600 ring-1 ring-slate-300 hover:bg-slate-50">Later →</Link>
          </form>
        }
      >
        <p className="mb-2 text-xs text-slate-500">
          Each cell: hours booked / hours available (working time × parallel stations). Booked = committed schedules and work in progress.
          {holidays.length > 0 && <> Holidays in range: {holidays.map((d) => `${d.label} (${d.holiday})`).join(", ")}.</>}
          {hiddenBookings > 0 && <> {hiddenBookings} booking(s) belong to jobcards outside your view and count as other work.</>}
        </p>
        {load.rows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
            <ChartGantt className="mx-auto mb-2 h-6 w-6 text-slate-300" aria-hidden="true" />
            No machines, work centres or booked work in this range.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full border-collapse text-xs">
              <thead>
                <tr>
                  <th className={cn(th, "sticky left-0 z-10 min-w-[200px]")}>Resource</th>
                  {load.days.map((d) => (
                    <th key={d.date} className={cn(th, "text-center whitespace-nowrap", d.holiday && "bg-amber-50 text-amber-700")} title={d.holiday ?? undefined}>
                      {d.label}
                    </th>
                  ))}
                  <th className={cn(th, "text-right")}>Total</th>
                </tr>
              </thead>
              <tbody>
                {load.rows.map((r) => <LoadGridRow key={r.key} row={r} />)}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Late committed jobcards">
          {load.lateJobcards.length === 0 ? (
            <p className="text-sm text-slate-500">No committed jobcard finishes after its end date.</p>
          ) : (
            <table className="w-full border-collapse">
              <thead><tr><th className={th}>Jobcard</th><th className={th}>Planned finish</th><th className={th}>End date</th><th className={cn(th, "text-right")}>Late</th></tr></thead>
              <tbody>
                {load.lateJobcards.map((j) => (
                  <tr key={j.id} className="border-t border-slate-100">
                    <td className={td}><Link href={`/jobcards/${j.id}`} className="font-medium text-indigo-700 hover:underline">{j.number}</Link></td>
                    <td className={td}>{fmtIstDateTime(Date.parse(j.finish))}</td>
                    <td className={td}>{fmtIstDay(istMidnightMs(j.endDate))}</td>
                    <td className={cn(td, "text-right")}><Badge status="OVERDUE" label={`${j.lateDays} d late`} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <section id="stopped">
          <Card title="Down or unavailable resources">
            {stopped.length === 0 ? (
              <p className="text-sm text-slate-500">Every machine and work centre can be planned. Open downtime or a retired machine shows here and is refused by the scheduler.</p>
            ) : (
              <ul className="space-y-2">
                {stopped.map((r) => (
                  <li key={r.key} className="flex items-start gap-2 text-sm">
                    <CircleAlert className={cn("mt-0.5 h-4 w-4 shrink-0", r.state === "DOWN" ? "text-rose-500" : "text-slate-400")} aria-hidden="true" />
                    <span>
                      <span className="font-medium text-slate-800">{r.code}</span> <span className="text-slate-500">{r.name}</span>
                      <span className="block text-xs text-slate-600">{r.stateReason}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <LinkButton href="/downtime" label="Downtime log" variant="secondary" />
              <LinkButton href="/shifts" label="Shifts and holidays" variant="secondary" />
            </div>
          </Card>
        </section>
      </div>
    </div>
  );
}

function LoadGridRow({ row }: { row: LoadRow }) {
  const indent = row.kind === "MACHINE" && row.parentCode;
  return (
    <tr className="border-t border-slate-100">
      <td className={cn(td, "sticky left-0 z-10 bg-white py-1.5", row.kind === "WORK_CENTER" && "font-semibold")}>
        <div className={cn("flex items-center gap-1.5", indent && "pl-4")}>
          <span className="text-slate-800">{row.code}</span>
          <span className="truncate text-[11px] font-normal text-slate-500" title={row.name}>{row.name}</span>
          {row.capacity !== null && row.capacity > 1 && <span className="text-[10px] font-normal text-slate-400">×{row.capacity}</span>}
          {row.state === "DOWN" && <Badge status="REJECTED" label="Down" />}
          {row.state === "UNAVAILABLE" && <Badge status="CANCELLED" label="Unavailable" />}
        </div>
      </td>
      {row.cells.map((c) => {
        const tone = c.availableHours === null ? (c.bookedHours > 0 ? "ok" : "empty") : loadTone(c.bookedHours, c.availableHours);
        return (
          <td key={c.date} className={cn("border-l border-slate-100 px-1.5 py-1.5 text-center tabular-nums whitespace-nowrap", CELL_TONE[tone])}
            title={`${row.code} ${c.date}: ${hoursLabel(c.bookedHours)} h booked of ${hoursLabel(c.availableHours)} h${c.utilisationPct !== null ? ` (${c.utilisationPct}%)` : ""}`}>
            {c.availableHours === 0 && c.bookedHours === 0 ? "—" : `${hoursLabel(c.bookedHours)}/${hoursLabel(c.availableHours)}`}
          </td>
        );
      })}
      <td className={cn(td, "py-1.5 text-right tabular-nums whitespace-nowrap")}>
        {hoursLabel(row.bookedHours)}/{hoursLabel(row.availableHours)}
        {row.utilisationPct !== null && <span className="ml-1 text-[10px] text-slate-500">{row.utilisationPct}%</span>}
      </td>
    </tr>
  );
}
