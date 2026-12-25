import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { downtimeCategoryLabel, istDateTimeInput, nowMs, type DowntimeCategoryKey } from "@/lib/oee";
import { canChangeEntry, jobcardOptions, machineOptions, peopleOptions, workCenterOptions } from "@/server/api/oee";
import { DowntimeForm } from "@/components/oee/DowntimeForm";

export const dynamic = "force-dynamic";

export default async function EditDowntimePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("downtime", "write");
  const id = posInt((await params).id);
  if (!id) notFound();
  const row = await prisma.machineDowntime.findUnique({ where: { id }, include: { machine: { select: { id: true, code: true, name: true, workCenterId: true, workCenter: { select: { code: true } } } } } });
  if (!row) notFound();

  if (!canChangeEntry(user, row.reportedById, row.createdAt)) {
    return (
      <div className="mx-auto max-w-xl rounded-xl bg-white p-6 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
        <p>Operators can correct only the stoppages they logged themselves, within 24 hours. Ask your department head to change this one.</p>
        <Link href={`/downtime/${row.id}`} className="mt-3 inline-block text-indigo-600 hover:underline">← Back to the stoppage</Link>
      </div>
    );
  }

  const [machines, workCenters, jobcards, people] = await Promise.all([
    machineOptions(),
    workCenterOptions(),
    jobcardOptions(user, prisma, row.jobcardId ? [row.jobcardId] : []),
    user.role === "OPERATOR" ? Promise.resolve(null) : peopleOptions(),
  ]);
  // A retired machine is not offered for new entries, but its own record must still show it.
  if (row.machine && !machines.some((m) => m.id === row.machine!.id)) {
    machines.unshift({ id: row.machine.id, code: row.machine.code, name: row.machine.name, workCenterId: row.machine.workCenterId, workCenterCode: row.machine.workCenter?.code ?? null, state: "RETIRED" });
  }

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title={`Edit stoppage #${row.id}`} subtitle={`${downtimeCategoryLabel(row.category)}${row.machine ? ` · ${row.machine.code}` : ""}`} />
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-6">
        <DowntimeForm mode="edit" recordId={row.id} machines={machines} workCenters={workCenters} jobcards={jobcards}
          reporters={people} currentUserId={user.id} nowInput={istDateTimeInput(nowMs())}
          initial={{
            machineId: row.machineId,
            workCenterId: row.workCenterId,
            category: row.category as DowntimeCategoryKey,
            isPlanned: row.isPlanned,
            startAt: istDateTimeInput(row.startAt),
            endAt: row.endAt ? istDateTimeInput(row.endAt) : null,
            reason: row.reason ?? "",
            actionTaken: row.actionTaken ?? "",
            jobcardId: row.jobcardId,
            reportedById: row.reportedById,
          }} />
      </div>
    </div>
  );
}
