import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { EARLIEST_INSTALL_DAY, MACHINE_LIMITS, MACHINE_TYPES, MAX_HOUR_RATE, machineFormOptions } from "@/server/api/machinesMaster";
import { MachineForm, type MachineFormValues } from "../MachineForm";

export const dynamic = "force-dynamic";

/** New machine. ?workCenterId= / ?departmentId= prefill the placement (e.g. from a work centre page). */
export default async function NewMachinePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("machines", "write");
  const sp = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const { departments, workCenters } = await machineFormOptions();
  const wantedWc = posInt(first(sp.workCenterId));
  const wantedDept = posInt(first(sp.departmentId));
  const initial: MachineFormValues = {
    code: "", name: "", machineType: "", make: "", model: "", serialNo: "", capacity: "", hourRate: "", installedOn: "",
    departmentId: wantedDept && departments.some((d) => d.id === wantedDept && d.isActive) ? String(wantedDept) : "",
    workCenterId: wantedWc && workCenters.some((w) => w.id === wantedWc && w.isActive) ? String(wantedWc) : "",
    notes: "",
  };
  return (
    <MachineForm mode="create" title="New Machine" subtitle="Machines appear on the scheduling board, the planner and in production batches"
      initial={initial} departments={departments} workCenters={workCenters} machineTypes={MACHINE_TYPES}
      limits={{ ...MACHINE_LIMITS, maxHourRate: MAX_HOUR_RATE, earliestInstallDay: EARLIEST_INSTALL_DAY }} backHref="/machines" />
  );
}
