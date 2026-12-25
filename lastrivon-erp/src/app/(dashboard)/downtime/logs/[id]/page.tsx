import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil } from "lucide-react";
import { openableJobcardIds, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { Badge, Card, PageHeader } from "@/components/ui";
import {
  downtimeCategoryLabel, fmtDuration, fmtPct, istClockLabel, longDayLabel, oeeBand, plannedProduction, r2, shiftWindow,
} from "@/lib/oee";
import { canChangeEntry, machineLogInclude, machineLogView, machineLogWhereForUser } from "@/server/api/oee";
import { Fact, OeeChip } from "@/components/oee/bits";
import { DeleteRecordButton } from "@/components/oee/RecordActions";

export const dynamic = "force-dynamic";

const num = (v: number) => r2(v).toLocaleString("en-IN");

export default async function ProductionLogPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("downtime");
  const id = posInt((await params).id);
  if (!id) notFound();
  // Outside the user's row scope the log does not exist for them (same rule as GET /api/machine-logs/:id).
  const row = await prisma.machineLog.findFirst({
    where: { AND: [{ id }, await machineLogWhereForUser(user)] },
    include: { ...machineLogInclude, shift: { select: { id: true, code: true, name: true, startTime: true, endTime: true, breakMinutes: true } } },
  });
  if (!row) notFound();
  const log = machineLogView(row);
  const creator = row.createdById ? await prisma.user.findUnique({ where: { id: row.createdById }, select: { name: true } }) : null;
  const mayChange = canChangeEntry(user, row.createdById, row.createdAt);
  // Link the jobcard only when /jobcards/:id opens for this user; otherwise its number is plain text.
  const jobcardOpenable = log.jobcard ? (await openableJobcardIds(user, [log.jobcard.id])).includes(log.jobcard.id) : false;

  // Stoppages recorded inside the shift (what the planned / run defaults were based on).
  const window = row.shift ? shiftWindow(log.date, row.shift) : null;
  const stops = window && (row.machineId || row.workCenterId)
    ? await prisma.machineDowntime.findMany({
      where: {
        AND: [
          row.machineId
            ? { OR: [{ machineId: row.machineId }, ...(row.workCenterId ? [{ machineId: null, workCenterId: row.workCenterId }] : [])] }
            : { machineId: null, workCenterId: row.workCenterId },
          { startAt: { lt: new Date(window.end) } },
          { OR: [{ endAt: null }, { endAt: { gt: new Date(window.start) } }] },
        ],
      },
      orderBy: { startAt: "asc" },
      select: { id: true, startAt: true, endAt: true, category: true, isPlanned: true, reason: true },
    })
    : [];
  const calc = row.shift
    ? plannedProduction(row.shift, log.date, stops.map((s) => ({ start: s.startAt.getTime(), end: s.endAt?.getTime() ?? null, isPlanned: s.isPlanned })))
    : null;
  const idealMinutes = (log.idealCycleSeconds * log.totalQty) / 60;
  const band = oeeBand(log.oee);
  const target = log.machine ? `${log.machine.code} · ${log.machine.name}` : log.workCenter ? `${log.workCenter.code} · ${log.workCenter.name} (whole work centre)` : "-";

  return (
    <div>
      <PageHeader title={`Production log — ${target}`}
        subtitle={`${longDayLabel(log.date)}${log.shift ? ` · shift ${log.shift.code} (${log.shift.name})` : ""} · logged ${istClockLabel(row.createdAt)}${creator ? ` by ${creator.name}` : ""}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {mayChange && (
              <Link href={`/downtime/logs/${log.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
              </Link>
            )}
            {mayChange && <DeleteRecordButton endpoint={`/api/machine-logs/${log.id}`} confirm="Delete this production log?" redirectTo="/downtime/logs" />}
            <Link href="/downtime/logs" className="text-sm text-slate-500 hover:text-slate-700">← All logs</Link>
          </div>
        } />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Shift record" className="lg:col-span-2">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Fact label="Machine">
              {log.machine && can(user.role, "machines", "read") ? <Link href={`/machines/${log.machine.id}`} className="text-indigo-600 hover:underline">{target}</Link> : target}
            </Fact>
            <Fact label="Work centre">{log.workCenter ? `${log.workCenter.code} · ${log.workCenter.name}` : "-"}</Fact>
            <Fact label="Operator">{log.operator?.name ?? "-"}</Fact>
            <Fact label="Jobcard">
              {log.jobcard ? (jobcardOpenable ? <Link href={`/jobcards/${log.jobcard.id}`} className="text-indigo-600 hover:underline">{log.jobcard.number}</Link> : log.jobcard.number) : "-"}
              {log.operation ? <span className="block text-xs text-slate-500">Operation {log.operation.sequence} · {log.operation.processName}</span> : null}
            </Fact>
            <Fact label="Planned production">{fmtDuration(log.plannedMinutes)}</Fact>
            <Fact label="Run time">{fmtDuration(log.runMinutes)}</Fact>
            <Fact label="Ideal cycle time">{log.idealCycleSeconds ? `${num(log.idealCycleSeconds)} s / piece` : <span className="text-amber-700">Not set</span>}</Fact>
            <Fact label="Produced">{num(log.totalQty)} total · {num(log.goodQty)} good · {num(log.rejectQty)} rejected</Fact>
            <Fact label="Lost run time">{fmtDuration(Math.max(0, log.plannedMinutes - log.runMinutes))}</Fact>
            <Fact label="Remarks" className="sm:col-span-2 lg:col-span-3">{log.remarks || "-"}</Fact>
          </div>
        </Card>

        <Card title="OEE for this shift">
          <div className="flex items-baseline justify-between">
            <span className="text-3xl font-bold tabular-nums text-slate-900">{fmtPct(log.oee)}</span>
            <OeeChip value={log.oee} />
          </div>
          <dl className="mt-3 space-y-2 text-xs text-slate-600">
            <div>
              <dt className="flex justify-between font-medium text-slate-800"><span>Availability</span><span className="tabular-nums">{fmtPct(log.availability)}</span></dt>
              <dd>run ÷ planned = {num(Math.min(log.runMinutes, log.plannedMinutes))} ÷ {num(log.plannedMinutes)} min</dd>
            </div>
            <div>
              <dt className="flex justify-between font-medium text-slate-800"><span>Performance</span><span className="tabular-nums">{fmtPct(log.performance)}</span></dt>
              <dd>ideal cycle × total ÷ run = {num(log.idealCycleSeconds)} s × {num(log.totalQty)} = {num(idealMinutes)} min ÷ {num(log.runMinutes)} min{idealMinutes > log.runMinutes + 0.5 ? " (capped at 100 %: check the ideal cycle time)" : ""}</dd>
            </div>
            <div>
              <dt className="flex justify-between font-medium text-slate-800"><span>Quality</span><span className="tabular-nums">{fmtPct(log.quality)}</span></dt>
              <dd>good ÷ total = {num(log.goodQty)} ÷ {num(log.totalQty)}</dd>
            </div>
            <div className="border-t border-slate-100 pt-2 text-slate-500">OEE = availability × performance × quality · {band.label}</div>
          </dl>
        </Card>
      </div>

      {row.shift && calc && (
        <Card title={`Shift ${row.shift.code} calendar and recorded stoppages`} className="mt-4">
          <p className="text-sm text-slate-600">
            {row.shift.startTime}–{row.shift.endTime}: {calc.spanMinutes} min − break {calc.breakMinutes} − planned stops {num(calc.plannedDowntimeMinutes)} = planned {calc.plannedMinutes} min;
            − unplanned stops {num(calc.unplannedDowntimeMinutes)} = expected run {calc.runMinutes} min.
            {calc.plannedMinutes !== log.plannedMinutes || calc.runMinutes !== log.runMinutes ? " The logged figures differ (overtime, a shared shift, or a correction)." : ""}
          </p>
          {stops.length > 0 ? (
            <ul className="mt-3 divide-y divide-slate-100 text-sm">
              {stops.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center gap-2 py-2">
                  <Badge status={s.category} label={downtimeCategoryLabel(s.category)} />
                  {s.isPlanned && <span className="text-xs text-sky-700">planned</span>}
                  <Link href={`/downtime/${s.id}`} className="tabular-nums text-indigo-600 hover:underline">
                    {istClockLabel(s.startAt)} – {s.endAt ? istClockLabel(s.endAt) : "still open"}
                  </Link>
                  {s.reason && <span className="text-slate-500">{s.reason}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-slate-500">No stoppage recorded in this shift.</p>
          )}
        </Card>
      )}
    </div>
  );
}
