import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { Card, PageHeader } from "@/components/ui";
import { WorkCenterForm } from "@/components/routing/WorkCenterForm";

export const dynamic = "force-dynamic";

export default async function NewWorkCenterPage() {
  await requirePageAccess("routing", "write");
  const [departments, machines] = await Promise.all([
    prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.machine.findMany({
      where: { status: "ACTIVE" },
      select: { id: true, code: true, name: true, department: { select: { name: true } }, workCenter: { select: { code: true } } },
      orderBy: { code: "asc" },
    }),
  ]);

  return (
    <div className="max-w-5xl">
      <PageHeader title="New work center" subtitle="A machine group, cell or manned station. Capacity = hours per day × parallel stations × efficiency, on working days." />
      <Card>
        <WorkCenterForm
          mode="create"
          initial={{ code: "", name: "", departmentId: "", kind: "MACHINE", capacityHoursPerDay: "8", efficiencyPct: "100", costPerHour: "0", parallelStations: "1", remarks: "" }}
          departments={departments}
          machines={machines.map((m) => ({ id: m.id, code: m.code, name: m.name, workCenterCode: m.workCenter?.code ?? null, departmentName: m.department?.name ?? null }))}
        />
      </Card>
      <p className="mt-3 text-xs text-slate-500">
        Working days come from the shifts (default Monday to Saturday) and plant holidays. <Link href="/work-centers" className="font-medium text-indigo-600 hover:underline">Back to work centers</Link>
      </p>
    </div>
  );
}
