import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { addDays, longDayLabel, storedDay } from "@/lib/oee";
import { canChangeEntry, jobcardOptions, machineLogWhereForUser, machineOptions, peopleOptions, workCenterOptions } from "@/server/api/oee";
import { MachineLogForm } from "@/components/oee/MachineLogForm";

export const dynamic = "force-dynamic";

export default async function EditProductionLogPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("downtime", "write");
  const id = posInt((await params).id);
  if (!id) notFound();
  // Outside the user's row scope the log does not exist for them (PUT /api/machine-logs/:id answers 404 too).
  const row = await prisma.machineLog.findFirst({
    where: { AND: [{ id }, await machineLogWhereForUser(user)] },
    include: { machine: { select: { id: true, code: true, name: true, workCenterId: true, workCenter: { select: { code: true } } } } },
  });
  if (!row) notFound();
  if (!canChangeEntry(user, row.createdById, row.createdAt)) {
    return (
      <div className="mx-auto max-w-xl rounded-xl bg-white p-6 text-sm text-slate-600 shadow-sm ring-1 ring-slate-200">
        <p>Operators can correct only the production logs they entered themselves, within 24 hours. Ask your department head to change this one.</p>
        <Link href={`/downtime/logs/${row.id}`} className="mt-3 inline-block text-indigo-600 hover:underline">← Back to the log</Link>
      </div>
    );
  }

  const [machines, workCenters, shifts, jobcards, operators] = await Promise.all([
    machineOptions(),
    workCenterOptions(),
    prisma.shift.findMany({
      where: { OR: [{ isActive: true }, ...(row.shiftId ? [{ id: row.shiftId }] : [])] },
      orderBy: [{ startTime: "asc" }, { code: "asc" }],
      select: { id: true, code: true, name: true, startTime: true, endTime: true, workCenterId: true, isActive: true },
    }),
    jobcardOptions(user, prisma, row.jobcardId ? [row.jobcardId] : []),
    user.role === "OPERATOR" ? Promise.resolve(null) : peopleOptions(prisma, ["OPERATOR", "DEPARTMENT_HEAD", "PROJECT_ENGINEER", "STAFF", "MANAGER"]),
  ]);
  if (row.machine && !machines.some((m) => m.id === row.machine!.id)) {
    machines.unshift({ id: row.machine.id, code: row.machine.code, name: row.machine.name, workCenterId: row.machine.workCenterId, workCenterCode: row.machine.workCenter?.code ?? null, state: "RETIRED" });
  }
  if (operators && row.operatorId && !operators.some((o) => o.id === row.operatorId)) {
    const op = await prisma.user.findUnique({ where: { id: row.operatorId }, select: { id: true, name: true } });
    if (op) operators.unshift({ id: op.id, label: op.name });
  }
  const today = todayISO();
  const day = storedDay(row.date);

  return (
    <div>
      <PageHeader title={`Edit production log #${row.id}`} subtitle={`${longDayLabel(day)}${row.machine ? ` · ${row.machine.code}` : ""}`} />
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-6">
        <MachineLogForm mode="edit" logId={row.id} machines={machines} workCenters={workCenters} shifts={shifts} jobcards={jobcards}
          operators={operators} today={today} minDate={user.role === "OPERATOR" ? (day < addDays(today, -1) ? day : addDays(today, -1)) : undefined}
          initial={{
            date: day,
            shiftId: row.shiftId,
            machineId: row.machineId,
            workCenterId: row.workCenterId,
            jobcardId: row.jobcardId,
            operationId: row.operationId,
            operatorId: row.operatorId,
            plannedMinutes: row.plannedMinutes,
            runMinutes: row.runMinutes,
            idealCycleSeconds: Number(row.idealCycleSeconds),
            totalQty: Number(row.totalQty),
            goodQty: Number(row.goodQty),
            rejectQty: Number(row.rejectQty),
            remarks: row.remarks ?? "",
          }} />
      </div>
    </div>
  );
}
