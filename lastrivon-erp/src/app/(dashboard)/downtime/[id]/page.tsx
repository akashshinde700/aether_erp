import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil } from "lucide-react";
import { openableJobcardIds, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { Badge, Card, PageHeader } from "@/components/ui";
import { addDays, dayToDate, downtimeCategoryLabel, fmtDuration, istClockLabel, istDateTimeInput, istDay, MINUTE_MS, nowMs } from "@/lib/oee";
import { canChangeEntry, machineLogInclude, machineLogView, machineLogWhereForUser } from "@/server/api/oee";
import { Fact, MachineStateBadge } from "@/components/oee/bits";
import { CloseDowntimeForm } from "@/components/oee/CloseDowntimeForm";
import { DeleteRecordButton } from "@/components/oee/RecordActions";
import { ProductionLogList } from "@/components/oee/ProductionLogList";

export const dynamic = "force-dynamic";

export default async function DowntimeDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("downtime");
  const id = posInt((await params).id);
  if (!id) notFound();
  const row = await prisma.machineDowntime.findUnique({
    where: { id },
    include: {
      machine: { select: { id: true, code: true, name: true, status: true } },
      workCenter: { select: { id: true, code: true, name: true } },
      reportedBy: { select: { name: true } },
      jobcard: { select: { id: true, number: true, itemDescription: true } },
    },
  });
  if (!row) notFound();
  const now = nowMs();
  const closer = row.closedById ? await prisma.user.findUnique({ where: { id: row.closedById }, select: { name: true } }) : null;
  const minutes = Math.round(((row.endAt?.getTime() ?? now) - row.startAt.getTime()) / MINUTE_MS);
  const canWrite = can(user.role, "downtime", "write");
  const mayChange = canChangeEntry(user, row.reportedById, row.createdAt, now);
  // Link the jobcard only when /jobcards/:id opens for this user; otherwise its number is plain text.
  const jobcardOpenable = row.jobcard ? (await openableJobcardIds(user, [row.jobcard.id])).includes(row.jobcard.id) : false;

  // Production logged on the same machine (or work centre) on the days the stop touched, within the user's row scope.
  const firstDay = istDay(row.startAt);
  const lastDay = istDay(row.endAt ?? new Date(now));
  const logs = await prisma.machineLog.findMany({
    where: {
      AND: [
        {
          date: { gte: dayToDate(addDays(firstDay, -1)), lte: dayToDate(lastDay) },
          ...(row.machineId ? { machineId: row.machineId } : { workCenterId: row.workCenterId }),
        },
        await machineLogWhereForUser(user),
      ],
    },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: 20,
    include: machineLogInclude,
  });

  const title = row.machine ? `${row.machine.code} · ${row.machine.name}` : row.workCenter ? `${row.workCenter.code} · ${row.workCenter.name} (whole work centre)` : "Stoppage";
  return (
    <div>
      <PageHeader title={`${downtimeCategoryLabel(row.category)} — ${title}`}
        subtitle={`Stoppage #${row.id} · logged ${istClockLabel(row.createdAt)}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {mayChange && (
              <Link href={`/downtime/${row.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
              </Link>
            )}
            {mayChange && <DeleteRecordButton endpoint={`/api/downtime/${row.id}`} confirm="Delete this stoppage record?" redirectTo="/downtime" />}
            <Link href="/downtime" className="text-sm text-slate-500 hover:text-slate-700">← All stoppages</Link>
          </div>
        } />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Details" className="lg:col-span-2">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Badge status={row.endAt ? "CLOSED" : "OPEN"} label={row.endAt ? "Closed" : "Open"} />
            <Badge status={row.category} label={downtimeCategoryLabel(row.category)} />
            <Badge status={row.isPlanned ? "PLANNED_MAINTENANCE" : "PLAIN"} label={row.isPlanned ? "Planned stop" : "Unplanned"} />
            {!row.endAt && !row.isPlanned && <MachineStateBadge state="DOWN" />}
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Fact label="Machine">
              {row.machine ? (can(user.role, "machines", "read") ? <Link href={`/machines/${row.machine.id}`} className="text-indigo-600 hover:underline">{row.machine.code} · {row.machine.name}</Link> : `${row.machine.code} · ${row.machine.name}`) : "Whole work centre"}
            </Fact>
            <Fact label="Work centre">{row.workCenter ? `${row.workCenter.code} · ${row.workCenter.name}` : "-"}</Fact>
            <Fact label="Duration"><span className={row.endAt ? "" : "font-semibold text-rose-600"}>{fmtDuration(minutes)}{row.endAt ? "" : " so far"}</span></Fact>
            <Fact label="Stopped at">{istClockLabel(row.startAt)}</Fact>
            <Fact label="Running again at">{row.endAt ? istClockLabel(row.endAt) : <span className="text-rose-600">Still stopped</span>}</Fact>
            <Fact label="Jobcard">
              {row.jobcard ? (jobcardOpenable ? <Link href={`/jobcards/${row.jobcard.id}`} className="text-indigo-600 hover:underline">{row.jobcard.number}</Link> : row.jobcard.number) : "-"}
            </Fact>
            <Fact label="Reported by">{row.reportedBy?.name ?? "-"}</Fact>
            <Fact label="Closed by">{closer?.name ?? "-"}</Fact>
            <Fact label="Counted as">{row.isPlanned ? "Less planned production time" : "Lost run time (availability)"}</Fact>
            <Fact label="Reason" className="sm:col-span-2 lg:col-span-3">{row.reason || "-"}</Fact>
            <Fact label="Action taken" className="sm:col-span-2 lg:col-span-3">{row.actionTaken || "-"}</Fact>
          </div>
        </Card>

        {!row.endAt && canWrite ? (
          <Card title="Machine running again?">
            <CloseDowntimeForm id={row.id} category={row.category} startIso={row.startAt.toISOString()} nowInput={istDateTimeInput(now)} existingAction={row.actionTaken ?? ""} />
          </Card>
        ) : (
          <Card title="How this counts in OEE">
            <p className="text-sm text-slate-600">
              {row.isPlanned
                ? "A planned stop is taken off the shift before availability is worked out, so it lowers planned production time, not OEE."
                : "An unplanned stop is lost run time: availability = run time ÷ planned production time falls by the minutes inside each shift."}
              {row.category === "BREAKDOWN" && !row.isPlanned ? " Breakdowns also count for MTTR (mean time to repair) and MTBF (mean time between failures)." : ""}
            </p>
          </Card>
        )}
      </div>

      <div className="mt-5">
        <h2 className="mb-2 text-sm font-semibold text-slate-800">Production logged {row.machineId ? "on this machine" : "in this work centre"} around this stop</h2>
        <ProductionLogList rows={logs.map(machineLogView)} pageSize={10} compact />
      </div>
    </div>
  );
}
