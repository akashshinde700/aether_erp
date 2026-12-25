import Link from "next/link";
import { CalendarRange, CircleAlert, Clock, Gauge, Hourglass, TriangleAlert } from "lucide-react";
import { jobcardWriteAccessError, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtDate, todayISO } from "@/lib/format";
import { BUCKET_BEFORE, BUCKET_LATER, BUCKET_PAST_DUE, BUCKET_UNSCHEDULED, WORK_CENTER_KIND_LABEL, r2, utilisation, utilisationTone, type CapacityCell, type WorkCenterKindKey } from "@/lib/capacity";
import { loadCapacity } from "@/server/api/routing";
import { Badge, Card, PageHeader, cn, td, th } from "@/components/ui";
import { Stat, fmtHours } from "@/components/routing/Stat";
import { ReplanButton } from "@/components/routing/ReplanButton";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const CELL_TONE = {
  empty: "bg-white text-slate-400",
  ok: "bg-emerald-50 text-emerald-900",
  warn: "bg-amber-50 text-amber-900",
  over: "bg-rose-100 text-rose-900 font-semibold",
} as const;

const WEEK_CHOICES = [4, 6, 8, 12];

export default async function CapacityPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("routing");
  const sp = await searchParams;
  const weeksRaw = Number(first(sp.weeks));
  const wcRaw = first(sp.wc);
  const query = {
    from: first(sp.from) ?? null,
    weeks: Number.isFinite(weeksRaw) && weeksRaw > 0 ? weeksRaw : 6,
    departmentId: posInt(first(sp.dept)),
    includeOnHold: first(sp.onHold) === "1",
    workCenter: wcRaw === "none" ? ("none" as const) : posInt(wcRaw),
    bucket: first(sp.bucket) ?? null,
  };
  const result = await loadCapacity(user, query);
  const { plan, drill } = result;
  const canReplan = can(user.role, "routing", "write") && can(user.role, "jobcards", "write");
  const canOpenJobcards = can(user.role, "jobcards", "read");

  const baseQs = new URLSearchParams();
  if (first(sp.from) && result.query.from !== todayISO()) baseQs.set("from", result.query.from);
  if (result.query.weeks !== 6) baseQs.set("weeks", String(result.query.weeks));
  if (result.query.departmentId) baseQs.set("dept", String(result.query.departmentId));
  if (result.query.includeOnHold) baseQs.set("onHold", "1");
  const hrefWith = (extra: Record<string, string>) => {
    const qs = new URLSearchParams(baseQs);
    for (const [k, v] of Object.entries(extra)) qs.set(k, v);
    const s = qs.toString();
    return `/capacity${s ? `?${s}` : ""}`;
  };
  const drillHref = (wc: number | "none", bucket: string) => `${hrefWith({ wc: String(wc), bucket })}#drill`;

  const weekTotals = plan.weeks.map((w, i) => {
    const required = r2(plan.rows.reduce((s, r) => s + r.cells[i].requiredHours, 0));
    const available = r2(plan.rows.reduce((s, r) => s + r.cells[i].availableHours, 0));
    return { key: w.key, required, available, pct: utilisation(required, available) };
  });
  const hasUnassigned = plan.unassigned.opCount > 0;
  // A plan that starts after today has an extra column for the work due before its first week.
  const showBefore = plan.from !== plan.today;
  const overloadedCenters = plan.rows.filter((r) => r.overloadedWeeks > 0);
  const bottleneck = [...plan.rows].sort((a, b) => (b.peakUtilisationPct ?? -1) - (a.peakUtilisationPct ?? -1))[0];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Capacity Planning"
        subtitle="Required hours of open jobcard operations against work-center capacity, week by week"
        actions={
          <>
            <Link href="/work-centers" className="text-sm font-medium text-slate-600 hover:underline">Work centers</Link>
            <Link href="/routings" className="text-sm font-medium text-slate-600 hover:underline">Routings</Link>
          </>
        }
      />

      <form method="get" action="/capacity" className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
        <label className="block text-xs font-medium text-slate-600">Department
          <select name="dept" defaultValue={result.query.departmentId ? String(result.query.departmentId) : ""} className="mt-1 block w-48 rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
            <option value="">All departments</option>
            {result.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </label>
        <label className="block text-xs font-medium text-slate-600">From
          <input type="date" name="from" defaultValue={result.query.from} min={todayISO()} className="mt-1 block rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500" />
        </label>
        <label className="block text-xs font-medium text-slate-600">Weeks
          <select name="weeks" defaultValue={String(result.query.weeks)} className="mt-1 block w-24 rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
            {[...new Set([...WEEK_CHOICES, result.query.weeks])].sort((a, b) => a - b).map((w) => <option key={w} value={w}>{w}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 pb-2 text-sm text-slate-700">
          <input type="checkbox" name="onHold" value="1" defaultChecked={result.query.includeOnHold} className="h-4 w-4 rounded border-slate-300 text-indigo-600" />
          Include on-hold jobcards
        </label>
        <button type="submit" className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">Update</button>
        {(baseQs.toString() || drill) && <Link href="/capacity" className="pb-2 text-sm font-medium text-slate-600 hover:underline">Reset</Link>}
      </form>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Required" value={fmtHours(plan.totals.requiredHours)} sub={`${plan.weeks.length} weeks on work centers${plan.unassigned.requiredHours > 0 ? ` · +${plan.unassigned.requiredHours} h without one` : ""}`} icon={<Clock className="h-4 w-4" />} />
        <Stat label="Available" value={fmtHours(plan.totals.availableHours)} sub="effective capacity, working days" icon={<CalendarRange className="h-4 w-4" />} />
        <Stat label="Utilisation" value={plan.totals.utilisationPct === null ? "—" : `${plan.totals.utilisationPct}%`} tone={(plan.totals.utilisationPct ?? 0) > 100 ? "rose" : (plan.totals.utilisationPct ?? 0) >= 85 ? "amber" : "emerald"}
          sub={bottleneck && bottleneck.peakUtilisationPct !== null ? `peak ${bottleneck.code} ${bottleneck.peakUtilisationPct}%` : "all work centers"} icon={<Gauge className="h-4 w-4" />} />
        <Stat label="Overloaded weeks" value={plan.totals.overloadedCells} tone={plan.totals.overloadedCells ? "rose" : "emerald"} sub={overloadedCenters.length ? `work-center weeks over capacity: ${overloadedCenters.map((r) => r.code).slice(0, 3).join(", ")}${overloadedCenters.length > 3 ? "…" : ""}` : "none over capacity"} icon={<TriangleAlert className="h-4 w-4" />} />
        <Stat label="Past due" value={fmtHours(plan.totals.pastDueHours + plan.unassigned.pastDueHours)} tone={plan.totals.pastDueHours + plan.unassigned.pastDueHours > 0 ? "rose" : "slate"} sub="window ended before today" icon={<Hourglass className="h-4 w-4" />} />
        <Stat label="Unscheduled" value={fmtHours(plan.totals.unscheduledHours + plan.unassigned.unscheduledHours)} tone={plan.totals.unscheduledHours + plan.unassigned.unscheduledHours > 0 ? "amber" : "slate"} sub="jobcards without dates" icon={<CircleAlert className="h-4 w-4" />} />
      </div>

      <Card title={`Load by work center and week (from ${fmtDate(plan.from)})`}>
        {plan.rows.length === 0 && !hasUnassigned ? (
          <div className="py-8 text-center">
            <p className="text-sm font-medium text-slate-700">No work centers{result.query.departmentId ? " in this department" : ""} yet.</p>
            <p className="mt-1 text-xs text-slate-500">Create work centers, give routings their work centers, then apply routings to jobcards to see the load here.</p>
            {can(user.role, "routing", "write") && <Link href="/work-centers/new" className="mt-3 inline-flex rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">New work center</Link>}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] border-separate border-spacing-0 text-sm">
              <thead>
                <tr>
                  <th scope="col" className={cn(th, "sticky left-0 z-10 min-w-[13rem]")}>Work center</th>
                  {plan.weeks.map((w) => <th key={w.key} scope="col" className={cn(th, "text-center")}>{w.label}</th>)}
                  <th scope="col" className={cn(th, "text-center")}>Past due</th>
                  {showBefore && <th scope="col" className={cn(th, "text-center")} title={`Due from today until ${fmtDate(plan.from)}`}>Before {fmtDate(plan.from)}</th>}
                  <th scope="col" className={cn(th, "text-center")}>Unscheduled</th>
                  <th scope="col" className={cn(th, "text-center")}>Later</th>
                </tr>
              </thead>
              <tbody>
                {plan.rows.map((row) => (
                  <tr key={row.workCenterId} id={`wc-${row.workCenterId}`} className="scroll-mt-24">
                    <th scope="row" className="sticky left-0 z-10 border-b border-slate-100 bg-white px-3 py-2 text-left align-top font-normal">
                      <Link href={`/work-centers/${row.workCenterId}`} className="font-medium text-indigo-700 hover:underline">{row.code}</Link>
                      {!row.isActive && <span className="ml-1 text-[11px] text-slate-400">(inactive)</span>}
                      <span className="block text-xs text-slate-700">{row.name}</span>
                      <span className="block text-[11px] text-slate-500">
                        {[row.departmentName, WORK_CENTER_KIND_LABEL[row.kind as WorkCenterKindKey] ?? row.kind].filter(Boolean).join(" · ")}
                      </span>
                      <span className="block text-[11px] text-slate-500">{row.dailyCapacityHours} h/day · {row.workingDaysLabel}</span>
                    </th>
                    {row.cells.map((cell, i) => (
                      <td key={cell.weekKey} className="border-b border-l border-slate-100 p-0 align-top">
                        <CellLink cell={cell} href={drillHref(row.workCenterId, cell.weekKey)} label={`${row.code}, ${plan.weeks[i].label}`} selected={drill?.workCenter?.id === row.workCenterId && drill.bucket === cell.weekKey} />
                      </td>
                    ))}
                    <ExtraCell hours={row.pastDueHours} href={drillHref(row.workCenterId, BUCKET_PAST_DUE)} tone="rose" selected={drill?.workCenter?.id === row.workCenterId && drill.bucket === BUCKET_PAST_DUE} />
                    {showBefore && <ExtraCell hours={row.beforeHours} href={drillHref(row.workCenterId, BUCKET_BEFORE)} tone="slate" selected={drill?.workCenter?.id === row.workCenterId && drill.bucket === BUCKET_BEFORE} />}
                    <ExtraCell hours={row.unscheduledHours} href={drillHref(row.workCenterId, BUCKET_UNSCHEDULED)} tone="amber" selected={drill?.workCenter?.id === row.workCenterId && drill.bucket === BUCKET_UNSCHEDULED} />
                    <ExtraCell hours={row.laterHours} href={drillHref(row.workCenterId, BUCKET_LATER)} tone="slate" selected={drill?.workCenter?.id === row.workCenterId && drill.bucket === BUCKET_LATER} />
                  </tr>
                ))}
                {hasUnassigned && (
                  <tr>
                    <th scope="row" className="sticky left-0 z-10 border-b border-slate-100 bg-amber-50/60 px-3 py-2 text-left align-top font-normal">
                      <span className="font-medium text-amber-800">No work center</span>
                      <span className="block text-[11px] text-amber-700">{plan.unassigned.opCount} open operation(s) — apply a routing to place them</span>
                    </th>
                    {plan.unassigned.cells.map((c) => (
                      <td key={c.weekKey} className="border-b border-l border-slate-100 p-0 align-top">
                        {c.requiredHours > 0 ? (
                          <Link href={drillHref("none", c.weekKey)} className="block px-2 py-2 text-center text-xs tabular-nums text-amber-800 hover:bg-amber-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400">
                            {c.requiredHours} h
                          </Link>
                        ) : <span className="block px-2 py-2 text-center text-xs text-slate-300">—</span>}
                      </td>
                    ))}
                    <ExtraCell hours={plan.unassigned.pastDueHours} href={drillHref("none", BUCKET_PAST_DUE)} tone="rose" />
                    {showBefore && <ExtraCell hours={plan.unassigned.beforeHours} href={drillHref("none", BUCKET_BEFORE)} tone="slate" />}
                    <ExtraCell hours={plan.unassigned.unscheduledHours} href={drillHref("none", BUCKET_UNSCHEDULED)} tone="amber" />
                    <ExtraCell hours={plan.unassigned.laterHours} href={drillHref("none", BUCKET_LATER)} tone="slate" />
                  </tr>
                )}
              </tbody>
              {plan.rows.length > 1 && (
                <tfoot>
                  <tr className="bg-slate-50">
                    <th scope="row" className="sticky left-0 z-10 bg-slate-50 px-3 py-2 text-left text-xs font-semibold text-slate-700">All work centers</th>
                    {weekTotals.map((t) => (
                      <td key={t.key} className="border-l border-slate-100 px-2 py-2 text-center text-xs tabular-nums text-slate-700">
                        {t.required} / {t.available} h
                        <span className={cn("block font-semibold", (t.pct ?? 0) > 100 ? "text-rose-700" : (t.pct ?? 0) >= 85 ? "text-amber-700" : "text-slate-700")}>{t.pct === null ? "—" : `${t.pct}%`}</span>
                      </td>
                    ))}
                    <td className="border-l border-slate-100 px-2 py-2 text-center text-xs tabular-nums text-slate-700">{r2(plan.totals.pastDueHours)} h</td>
                    {showBefore && <td className="border-l border-slate-100 px-2 py-2 text-center text-xs tabular-nums text-slate-700">{r2(plan.totals.beforeHours)} h</td>}
                    <td className="border-l border-slate-100 px-2 py-2 text-center text-xs tabular-nums text-slate-700">{r2(plan.totals.unscheduledHours)} h</td>
                    <td className="border-l border-slate-100 px-2 py-2 text-center text-xs tabular-nums text-slate-700">{r2(plan.totals.laterHours)} h</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1"><span className="h-3 w-3 rounded bg-emerald-100 ring-1 ring-emerald-200" aria-hidden="true" /> under 85%</span>
          <span className="inline-flex items-center gap-1"><span className="h-3 w-3 rounded bg-amber-100 ring-1 ring-amber-200" aria-hidden="true" /> 85–100%</span>
          <span className="inline-flex items-center gap-1"><span className="h-3 w-3 rounded bg-rose-200 ring-1 ring-rose-300" aria-hidden="true" /> over capacity</span>
          <span>Cells show required / available hours. Click a cell for the jobcards behind it.</span>
        </div>
      </Card>

      {drill && (
        <section id="drill" className="scroll-mt-24">
          <Card
            title={`${drill.workCenter ? `${drill.workCenter.code} · ${drill.workCenter.name}` : "No work center"} — ${drill.bucketLabel}`}
            actions={<Link href={`${hrefWith({})}${drill.workCenter ? `#wc-${drill.workCenter.id}` : ""}`} className="text-xs font-medium text-slate-600 hover:underline">Close</Link>}
          >
            {drill.rows.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr>
                      <th scope="col" className={th}>Jobcard</th>
                      <th scope="col" className={th}>Operation</th>
                      <th scope="col" className={th}>Priority</th>
                      <th scope="col" className={cn(th, "text-right")}>Hours here</th>
                      <th scope="col" className={cn(th, "text-right")}>Remaining</th>
                      <th scope="col" className={th}>Window</th>
                      <th scope="col" className={th}>Due</th>
                      {(canReplan || drill.workCenter === null) && <th scope="col" className={cn(th, "relative")}><span className="sr-only">Actions</span></th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {drill.rows.map((r) => {
                      const writable = canReplan && jobcardWriteAccessError(user, { projectEngineerId: r.projectEngineerId }) === null;
                      return (
                        <tr key={r.operationId}>
                          <td className={td}>
                            {canOpenJobcards ? <Link href={`/jobcards/${r.jobcardId}`} className="font-medium text-indigo-700 hover:underline">{r.number}</Link> : <span className="font-medium">{r.number}</span>}
                            <span className="block text-[11px] text-slate-500">{r.item}{r.party ? ` · ${r.party}` : ""}</span>
                          </td>
                          <td className={td}>
                            {r.sequence} · {r.processName}
                            <span className="block"><Badge status={r.operationStatus} /></span>
                          </td>
                          <td className={td}><Badge status={r.priority} /></td>
                          <td className={cn(td, "text-right font-medium tabular-nums")}>{fmtHours(r.hours)}</td>
                          <td className={cn(td, "text-right tabular-nums")}>{fmtHours(r.remainingHours)}</td>
                          <td className={cn(td, "whitespace-nowrap text-xs")}>
                            {r.plannedStart ? `${fmtDate(r.plannedStart)} – ${fmtDate(r.plannedEnd)}` : r.startDate || r.endDate ? `${fmtDate(r.startDate)} – ${fmtDate(r.endDate)}` : "-"}
                            <span className="block text-[11px] text-slate-500">{r.windowLabel}</span>
                          </td>
                          <td className={cn(td, "whitespace-nowrap")}>{fmtDate(r.endDate)}</td>
                          {(canReplan || drill.workCenter === null) && (
                            <td className={td}>
                              <div className="flex flex-col items-start gap-1">
                                {writable && <ReplanButton jobcardId={r.jobcardId} number={r.number} />}
                                {drill.workCenter === null && writable && <Link href={`/routings/apply?jobcardId=${r.jobcardId}`} className="text-xs font-medium text-indigo-600 hover:underline">Apply routing</Link>}
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-slate-50">
                      <td className={cn(td, "font-medium")} colSpan={3}>{drill.rows.length} operation(s){drill.hidden.jobcards ? ` + ${drill.hidden.jobcards} jobcard(s) outside your scope (${drill.hidden.hours} h)` : ""}</td>
                      <td className={cn(td, "text-right font-semibold tabular-nums")}>{fmtHours(drill.totalHours)}</td>
                      <td className={td} colSpan={(canReplan || drill.workCenter === null) ? 4 : 3} />
                    </tr>
                  </tfoot>
                </table>
              </div>
            ) : (
              <p className="text-sm text-slate-500">
                {drill.hidden.jobcards
                  ? `${drill.hidden.hours} h on ${drill.hidden.jobcards} jobcard(s) outside your scope.`
                  : "No open work in this cell."}
              </p>
            )}
          </Card>
        </section>
      )}

      <Card title="How this plan is built">
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600">
          <li>Required hours are the remaining estimate (estimated − actual) of open operations on draft and in-progress jobcards, spread evenly over the working days of the operation&apos;s planned dates, else the jobcard start–end dates, else its due date — never before today.</li>
          {showBefore && (
            <li>The plan starts on {fmtDate(plan.from)}. Work due from today until then is listed under &quot;Before {fmtDate(plan.from)}&quot;; only work whose dates ended before today is past due.</li>
          )}
          <li>Available hours = capacity hours per day × parallel stations × efficiency × working days. Plant working days: {result.plantCalendar.label}; a work center with shifts of its own also works on the days of those shifts.</li>
          <li>
            Holidays in the horizon: {result.holidays.length ? result.holidays.map((h) => `${fmtDate(h.date)} ${h.name}`).join(", ") : "none"}.
          </li>
          {result.onHold.jobcards > 0 && !result.onHold.included && (
            <li>
              {result.onHold.jobcards} on-hold jobcard(s) with {result.onHold.hours} h of open work are not counted. <Link href={hrefWith({ onHold: "1" })} className="font-medium text-indigo-600 hover:underline">Include them</Link>
            </li>
          )}
          {result.opsWithoutEstimate > 0 && (
            <li className="text-amber-700">{result.opsWithoutEstimate} open operation(s) have no estimated hours, so they add no load. Apply a routing (or set estimates on the jobcard) to count them.</li>
          )}
        </ul>
      </Card>
    </div>
  );
}

function CellLink({ cell, href, label, selected }: { cell: CapacityCell; href: string; label: string; selected: boolean }) {
  const tone = utilisationTone(cell);
  const pct = cell.utilisationPct === null ? (cell.requiredHours > 0 ? "no capacity" : "—") : `${cell.utilisationPct}%`;
  return (
    <Link href={href} aria-label={`${label}: ${cell.requiredHours} of ${cell.availableHours} hours, ${pct}`} aria-current={selected ? "true" : undefined}
      className={cn("block px-2 py-2 text-center text-xs tabular-nums hover:brightness-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400",
        CELL_TONE[tone], selected && "ring-2 ring-inset ring-indigo-500")}>
      <span className="block">{cell.requiredHours} / {cell.availableHours} h</span>
      <span className="block">{pct}</span>
      {cell.availableHours === 0 && cell.workingDays === 0 && cell.requiredHours === 0 && <span className="block text-[10px] text-slate-400">no working day</span>}
    </Link>
  );
}

function ExtraCell({ hours, href, tone, selected }: { hours: number; href: string; tone: "rose" | "amber" | "slate"; selected?: boolean }) {
  if (!(hours > 0)) return <td className="border-b border-l border-slate-100 px-2 py-2 text-center text-xs text-slate-300">—</td>;
  const cls = { rose: "text-rose-700 hover:bg-rose-50", amber: "text-amber-800 hover:bg-amber-50", slate: "text-slate-700 hover:bg-slate-50" }[tone];
  return (
    <td className="border-b border-l border-slate-100 p-0 align-top">
      <Link href={href} className={cn("block px-2 py-2 text-center text-xs font-medium tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-400", cls, selected && "ring-2 ring-inset ring-indigo-500")}>
        {hours} h
      </Link>
    </td>
  );
}
