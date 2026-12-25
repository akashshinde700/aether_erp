import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { EARLIEST_INSTALL_DAY, MACHINE_LIMITS, MACHINE_TYPES, MAX_HOUR_RATE, machineFormOptions } from "@/server/api/machinesMaster";
import { MachineForm, type MachineFormValues } from "../../MachineForm";

export const dynamic = "force-dynamic";

export default async function EditMachinePage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("machines", "write");
  const id = posInt((await params).id);
  if (!id) notFound();
  const m = await prisma.machine.findUnique({ where: { id } });
  if (!m) notFound();
  const { departments, workCenters } = await machineFormOptions({ departmentId: m.departmentId, workCenterId: m.workCenterId });
  const initial: MachineFormValues = {
    code: m.code,
    name: m.name,
    machineType: m.machineType ?? "",
    make: m.make ?? "",
    model: m.model ?? "",
    serialNo: m.serialNo ?? "",
    capacity: m.capacity ?? "",
    hourRate: m.hourRate === null ? "" : String(Number(m.hourRate)),
    installedOn: m.installedOn ? m.installedOn.toISOString().slice(0, 10) : "",
    departmentId: m.departmentId ? String(m.departmentId) : "",
    workCenterId: m.workCenterId ? String(m.workCenterId) : "",
    notes: m.notes ?? "",
  };
  return (
    <MachineForm mode="edit" machineId={id} title={`Edit ${m.code}`}
      subtitle={m.status === "RETIRED" ? "This machine is retired; the master details can still be corrected." : "Status changes go through Retire / Activate on the machine page"}
      initial={initial} departments={departments} workCenters={workCenters} machineTypes={MACHINE_TYPES}
      limits={{ ...MACHINE_LIMITS, maxHourRate: MAX_HOUR_RATE, earliestInstallDay: EARLIEST_INSTALL_DAY }} backHref={`/machines/${id}`} />
  );
}
