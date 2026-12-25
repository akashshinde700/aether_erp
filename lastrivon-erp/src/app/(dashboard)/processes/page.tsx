import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { PROCESS_STAGES, stageLabel } from "@/lib/processStages";
import { loadProcesses, type ProcessRow } from "@/server/api/processes";

export const dynamic = "force-dynamic";

export default async function ProcessesPage() {
  const user = await requirePageAccess("processes");
  const canWrite = can(user.role, "processes", "write");
  const [rows, departments] = await Promise.all([
    loadProcesses(),
    prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);

  // Department → stage overview (the order department heads see in their task picker).
  const groups = new Map<string, Map<string, ProcessRow[]>>();
  for (const row of rows) {
    const dept = row.department?.name ?? "Shared (any department)";
    const stages = groups.get(dept) ?? new Map<string, ProcessRow[]>();
    stages.set(row.stageLabel, [...(stages.get(row.stageLabel) ?? []), row]);
    groups.set(dept, stages);
  }

  const data = rows.map((p) => ({
    id: p.id,
    href: canWrite ? `/processes/${p.id}/edit` : "",
    code: p.code,
    name: p.name,
    department: p.department?.name ?? "Shared",
    departmentKey: p.departmentId ? String(p.departmentId) : "shared",
    stage: p.stageLabel,
    stageKey: p.stage ?? "none",
    approval: p.requiresApproval ? "DH approves" : "Auto-complete",
    hours: p.standardHours ?? "",
    sequence: p.sequence,
    status: p.isActive ? "ACTIVE" : "INACTIVE",
    description: p.description ?? "",
  }));

  return (
    <div className="space-y-5">
      <PageHeader title="Processes" subtitle="Process master: routing steps per department and workflow stage, used on jobcard operations and department tasks"
        actions={canWrite ? <LinkButton href="/processes/new" label="New Process" /> : undefined} />

      {groups.size > 0 && (
        <div className="grid gap-3 lg:grid-cols-2">
          {[...groups.entries()].map(([dept, stages]) => (
            <div key={dept} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
              <div className="mb-2 flex items-center gap-2">
                <span className="text-sm font-semibold text-slate-800">{dept}</span>
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">
                  {[...stages.values()].reduce((n, list) => n + list.length, 0)} steps
                </span>
              </div>
              <dl className="space-y-1.5">
                {[...stages.entries()].map(([stage, list]) => (
                  <div key={stage} className="grid grid-cols-[9.5rem_1fr] gap-2 text-xs">
                    <dt className="truncate font-medium text-slate-500" title={stage}>{stage}</dt>
                    <dd className="flex flex-wrap gap-1">
                      {list.map((p) => {
                        const chip = (
                          <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 ring-1 ${p.isActive ? "bg-white text-slate-700 ring-slate-200" : "bg-slate-50 text-slate-400 ring-slate-100 line-through"}`}>
                            {p.name}
                            {p.requiresApproval && <span className="rounded bg-indigo-50 px-1 text-[9px] font-semibold text-indigo-700">approval</span>}
                          </span>
                        );
                        return canWrite ? <Link key={p.id} href={`/processes/${p.id}/edit`} className="hover:opacity-80">{chip}</Link> : <span key={p.id}>{chip}</span>;
                      })}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      )}

      <DataTable rows={data} rowHrefKey="href" searchKeys={["code", "name", "department", "stage", "description"]} exportName="processes" pageSize={25}
        searchPlaceholder="Search code, process, department or stage…"
        emptyText="No processes yet." emptyAction={canWrite ? { href: "/processes/new", label: "New process" } : undefined}
        filters={[
          { key: "departmentKey", label: "Department", options: [...departments.map((d) => ({ value: String(d.id), label: d.name })), { value: "shared", label: "Shared" }] },
          { key: "stageKey", label: "Stage", options: [...PROCESS_STAGES.map((s) => ({ value: s.key, label: stageLabel(s.key) })), { value: "none", label: "No stage" }] },
          { key: "status", label: "Status", options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
        ]}
        columns={[
          { key: "code", label: "Code" },
          { key: "name", label: "Process", type: "strong" },
          { key: "department", label: "Department" },
          { key: "stage", label: "Stage" },
          { key: "approval", label: "Approval" },
          { key: "hours", label: "Std. hours", type: "num" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
