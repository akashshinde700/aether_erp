import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { addDays } from "@/lib/oee";
import { currentShift, jobcardOptions, machineOptions, peopleOptions, workCenterOptions } from "@/server/api/oee";
import { MachineLogForm } from "@/components/oee/MachineLogForm";

export const dynamic = "force-dynamic";

export default async function NewProductionLogPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("downtime", "write");
  const sp = await searchParams;
  const [machines, workCenters, shifts, jobcards, operators] = await Promise.all([
    machineOptions(),
    workCenterOptions(undefined, { activeOnly: true }),
    prisma.shift.findMany({
      where: { isActive: true },
      orderBy: [{ startTime: "asc" }, { code: "asc" }],
      select: { id: true, code: true, name: true, startTime: true, endTime: true, daysMask: true, workCenterId: true, isActive: true },
    }),
    jobcardOptions(user),
    user.role === "OPERATOR" ? Promise.resolve(null) : peopleOptions(prisma, ["OPERATOR", "DEPARTMENT_HEAD", "PROJECT_ENGINEER", "STAFF", "MANAGER"]),
  ]);
  const today = todayISO();
  const running = currentShift(shifts);
  const askedMachine = Number(sp.machineId);
  const askedShift = Number(sp.shiftId);
  const askedDate = typeof sp.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) && sp.date <= today ? sp.date : undefined;

  return (
    <div>
      <PageHeader title="Log production"
        subtitle="One entry per machine per shift. Planned and run time are filled in from the shift and the stoppages recorded for it." />
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 sm:p-6">
        <MachineLogForm mode="create" machines={machines} workCenters={workCenters} shifts={shifts} jobcards={jobcards} operators={operators}
          today={today} minDate={user.role === "OPERATOR" ? addDays(today, -1) : undefined}
          defaultShiftId={shifts.some((s) => s.id === askedShift) ? askedShift : running?.shift.id ?? null}
          defaultDate={askedDate ?? running?.day ?? today}
          defaultMachineId={machines.some((m) => m.id === askedMachine) ? askedMachine : null} />
      </div>
    </div>
  );
}
