import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { fmtMoney } from "@/lib/format";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { downtimeCategoryLabel, fmtDuration, istClockLabel, MINUTE_MS, nowMs } from "@/lib/oee";
import { machineStates } from "@/server/api/oee";
import { MACHINE_STATE_LABEL, machineStateKey, type MachineStateKey } from "@/server/api/machinesMaster";
import { MachineStateBadge } from "@/components/oee/bits";

export const dynamic = "force-dynamic";

/** Filter value of machines without a type / work centre / department. */
const NOT_SET = "(not set)";
const STATE_ORDER: MachineStateKey[] = ["RUNNING", "DOWN", "MAINTENANCE", "PLANNED_STOP", "RETIRED"];

const distinct = (values: string[]) => [...new Set(values)].sort((a, b) => (a === NOT_SET ? 1 : b === NOT_SET ? -1 : a.localeCompare(b)));

export default async function MachinesPage() {
  const user = await requirePageAccess("machines");
  const [rows, states] = await Promise.all([
    prisma.machine.findMany({ orderBy: { code: "asc" }, include: { department: true, workCenter: { select: { code: true, name: true } } } }),
    machineStates(),
  ]);
  const now = nowMs();
  const canWrite = can(user.role, "machines", "write");
  const data = rows.map((m) => {
    const st = states[m.id] ?? { state: m.status === "RETIRED" ? ("RETIRED" as const) : ("RUNNING" as const), since: null, category: null };
    const key = machineStateKey(st);
    const makeModel = [m.make, m.model].filter(Boolean).join(" · ");
    return {
      id: m.id, code: m.code, name: m.name,
      machineType: m.machineType ?? NOT_SET,
      makeModel: makeModel || "-",
      serialNo: m.serialNo ?? "",
      capacity: m.capacity ?? "-",
      department: m.department?.name ?? NOT_SET,
      workCenter: m.workCenter ? `${m.workCenter.code} · ${m.workCenter.name}` : NOT_SET,
      hourRateText: m.hourRate === null ? "-" : fmtMoney(Number(m.hourRate)),
      hourRate: m.hourRate === null ? "" : Number(m.hourRate),
      stateKey: key,
      stateText: MACHINE_STATE_LABEL[key],
      state: (
        <span className="inline-flex flex-wrap items-center gap-1.5" aria-label={MACHINE_STATE_LABEL[key]}>
          <MachineStateBadge state={st.state} label={key === "MAINTENANCE" ? "Under maintenance" : undefined} />
          {st.since && (
            <span className="text-xs text-slate-500">
              {downtimeCategoryLabel(st.category)} · {fmtDuration((now - Date.parse(st.since)) / MINUTE_MS)} (since {istClockLabel(st.since)})
            </span>
          )}
        </span>
      ),
      status: m.status, notes: m.notes ?? "",
    };
  });
  const count = (k: MachineStateKey) => data.filter((d) => d.stateKey === k).length;
  const rated = data.filter((d) => d.hourRate !== "");
  const avgRate = rated.length ? rated.reduce((sum, d) => sum + Number(d.hourRate), 0) / rated.length : null;
  const types = distinct(data.map((d) => d.machineType));
  const centres = distinct(data.map((d) => d.workCenter));
  const departments = distinct(data.map((d) => d.department));
  const opt = (v: string) => ({ value: v, label: v === NOT_SET ? "Not set" : v });

  return (
    <div>
      <PageHeader title="Machines" subtitle="Shop-floor resources — retire instead of delete, history stays intact"
        actions={canWrite ? <LinkButton href="/machines/new" label="New Machine" /> : undefined} />
      {rows.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm text-slate-600">
          <span className="font-medium text-slate-700">{rows.length} machine{rows.length === 1 ? "" : "s"}</span>
          <MachineStateBadge state="RUNNING" label={`${count("RUNNING")} running`} />
          <MachineStateBadge state="DOWN" label={`${count("DOWN")} down`} />
          {count("MAINTENANCE") > 0 && <MachineStateBadge state="PLANNED_STOP" label={`${count("MAINTENANCE")} under maintenance`} />}
          {count("PLANNED_STOP") > 0 && <MachineStateBadge state="PLANNED_STOP" label={`${count("PLANNED_STOP")} in other planned stop`} />}
          {count("RETIRED") > 0 && <MachineStateBadge state="RETIRED" label={`${count("RETIRED")} retired`} />}
          {avgRate !== null && (
            <span className="text-xs text-slate-500">Average machine-hour rate {fmtMoney(avgRate)} ({rated.length} rated)</span>
          )}
          {can(user.role, "downtime", "read") && <Link href="/downtime" className="ml-1 text-xs text-indigo-600 hover:underline">Downtime board →</Link>}
          {can(user.role, "oee", "read") && <Link href="/oee" className="text-xs text-indigo-600 hover:underline">OEE →</Link>}
          {can(user.role, "production-planning", "read") && <Link href="/scheduling/planner" className="text-xs text-indigo-600 hover:underline">Planner →</Link>}
        </div>
      )}
      <DataTable rows={data} searchKeys={["code", "name", "machineType", "makeModel", "serialNo", "department", "workCenter"]} exportName="machines" rowHrefPattern="/machines/"
        emptyText="No machines yet. Add the machines of the shop floor to plan, cost and track them."
        emptyAction={canWrite ? { href: "/machines/new", label: "New machine" } : undefined}
        filters={[
          { key: "stateKey", label: "State", options: STATE_ORDER.map((k) => ({ value: k, label: MACHINE_STATE_LABEL[k] })) },
          // The type filter is always offered (spec: type and state filters), even while no machine has a type yet.
          { key: "machineType", label: "Type", options: types.map(opt) },
          ...(centres.length > 1 ? [{ key: "workCenter", label: "Work centre", options: centres.map(opt) }] : []),
          ...(departments.length > 1 ? [{ key: "department", label: "Department", options: departments.map(opt) }] : []),
        ]}
        columns={[
          { key: "code", label: "Code" },
          { key: "name", label: "Name", type: "strong" },
          { key: "machineType", label: "Type" },
          { key: "makeModel", label: "Make · model" },
          { key: "capacity", label: "Capacity" },
          { key: "department", label: "Department" },
          { key: "workCenter", label: "Work centre" },
          { key: "hourRateText", label: "Hour rate", exportKey: "hourRate" },
          { key: "state", label: "Now", exportKey: "stateText" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
