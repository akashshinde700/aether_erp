import { Building, ChartGantt, Clock, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { r2, WORK_CENTER_KINDS, WORK_CENTER_KIND_LABEL } from "@/lib/capacity";
import { loadCapacity, loadWorkCenters } from "@/server/api/routing";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader } from "@/components/ui";
import { Stat, fmtHours } from "@/components/routing/Stat";

export const dynamic = "force-dynamic";

export default async function WorkCentersPage() {
  const user = await requirePageAccess("routing");
  const canWrite = can(user.role, "routing", "write");
  const [centers, capacity] = await Promise.all([loadWorkCenters(), loadCapacity(user, { weeks: 6 })]);
  const loadById = new Map(capacity.plan.rows.map((r) => [r.workCenterId, r]));

  const rows = centers.map((c) => {
    const load = loadById.get(c.id);
    const peak = load?.peakUtilisationPct ?? null;
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      department: c.departmentName ?? "-",
      kind: c.kind,
      kindLabel: c.kindLabel,
      hours: c.capacityHoursPerDay,
      stations: c.parallelStations,
      efficiency: c.efficiencyPct,
      effective: c.dailyCapacityHours,
      cost: c.costPerHour,
      machines: c.machines.length ? c.machines.map((m) => m.code).join(", ") : "-",
      routing: c.routingOps,
      openHours: c.openHours,
      load: !load || (load.requiredHours === 0 && load.pastDueHours === 0)
        ? "-"
        : `${peak === null ? "no capacity" : `${peak}% peak`}${load.overloadedWeeks ? ` · ${load.overloadedWeeks} wk over` : ""}${load.pastDueHours ? ` · ${load.pastDueHours} h past due` : ""}`,
      status: c.isActive ? "ACTIVE" : "INACTIVE",
    };
  });

  const active = centers.filter((c) => c.isActive);
  const dailyTotal = r2(active.reduce((s, c) => s + c.dailyCapacityHours, 0));
  const openHours = r2(centers.reduce((s, c) => s + c.openHours, 0));
  const openOps = centers.reduce((s, c) => s + c.openOps, 0);
  const overloaded = capacity.plan.rows.filter((r) => r.overloadedWeeks > 0).length;
  const departments = [...new Set(centers.map((c) => c.departmentName).filter((d): d is string => Boolean(d)))].sort();

  return (
    <div>
      <PageHeader
        title="Work Centers"
        subtitle="Machine groups, cells and manned stations that run routing operations — capacity, efficiency, cost per hour and machines"
        actions={
          <>
            <LinkButton href="/capacity" label="Capacity plan" variant="secondary" />
            {canWrite && <LinkButton href="/work-centers/new" label="New work center" />}
          </>
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Work centers" value={active.length} sub={`${centers.length - active.length} inactive`} icon={<Building className="h-4 w-4" />} />
        <Stat label="Daily capacity" value={fmtHours(dailyTotal)} sub="effective hours per working day (active)" icon={<Clock className="h-4 w-4" />} />
        <Stat label="Open load" value={fmtHours(openHours)} sub={`${openOps} open operation(s) still to do`} icon={<ChartGantt className="h-4 w-4" />} href="/capacity" />
        <Stat label="Overloaded (6 weeks)" value={overloaded} tone={overloaded ? "rose" : "emerald"} sub={overloaded ? "work centers with a week over capacity" : "no week over capacity"} icon={<TriangleAlert className="h-4 w-4" />} href="/capacity" />
      </div>
      <DataTable
        rows={rows}
        searchKeys={["code", "name", "department", "machines", "kindLabel"]}
        searchPlaceholder="Search code, name, department, machine…"
        rowHrefPattern="/work-centers/"
        exportName="work-centers"
        pageSize={25}
        emptyText="No work centers yet — create one for each machine group or manned station that does operations."
        emptyAction={canWrite ? { href: "/work-centers/new", label: "New work center" } : undefined}
        filters={[
          { key: "status", label: "Status", options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
          { key: "kind", label: "Kind", options: WORK_CENTER_KINDS.map((k) => ({ value: k, label: WORK_CENTER_KIND_LABEL[k] })) },
          ...(departments.length ? [{ key: "department", label: "Department", options: departments.map((d) => ({ value: d, label: d })) }] : []),
        ]}
        columns={[
          { key: "code", label: "Code", type: "docnum" },
          { key: "name", label: "Name", type: "strong" },
          { key: "department", label: "Department" },
          { key: "kindLabel", label: "Kind" },
          { key: "hours", label: "Hours / day", type: "num" },
          { key: "stations", label: "Stations", type: "num" },
          { key: "efficiency", label: "Efficiency", type: "pct" },
          { key: "effective", label: "Effective h / day", type: "num" },
          { key: "cost", label: "Cost / hour", type: "money" },
          { key: "machines", label: "Machines" },
          { key: "routing", label: "Routing steps", type: "num" },
          { key: "openHours", label: "Open load (h)", type: "num" },
          { key: "load", label: "Next 6 weeks" },
          { key: "status", label: "Status", type: "status" },
        ]}
      />
    </div>
  );
}
