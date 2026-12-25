import { FolderKanban, IndianRupee, SquareKanban, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtMoney } from "@/lib/format";
import { PRIORITY_LABEL, PROJECT_STATUS_LABEL, PROJECT_STATUSES, isProjectOpen, type PriorityKey, type ProjectStatusKey } from "@/lib/pm";
import { LinkButton, PageHeader } from "@/components/ui";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { PROJECT_STAGE_LABELS, PROJECT_STAGES } from "@/lib/projectStageMeta";
import { listProjectRows } from "@/server/api/pm";

export const dynamic = "force-dynamic";

export default async function ProjectsPage() {
  const user = await requirePageAccess("pm");
  const canWrite = can(user.role, "pm", "write");
  const projects = await listProjectRows(user);
  const open = projects.filter((p) => isProjectOpen(p.status));
  const atRisk = open.filter((p) => p.risk.length > 0);
  const budget = open.reduce((s, p) => s + p.budget.total, 0);
  const actual = open.reduce((s, p) => s + p.actual.total, 0);
  const managers = [...new Set(projects.map((p) => p.managerName).filter((m): m is string => Boolean(m)))].sort();
  const awaiting = projects.filter((p) => p.stage === "PENDING_APPROVAL").length;

  const rows = projects.map((p) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    customer: p.partyName ?? "Internal",
    manager: p.managerName ?? "-",
    status: p.status,
    stage: p.stage,
    priority: PRIORITY_LABEL[p.priority as PriorityKey] ?? p.priority,
    progress: p.progress,
    endDate: p.revisedEndDate ?? p.endDate,
    budget: p.budget.total,
    actual: p.actual.total,
    usedPct: p.usedPct ?? 0,
    healthLabel: p.health,
    health: !isProjectOpen(p.status) ? "closed" : p.risk.length ? "attention" : p.status === "ON_HOLD" ? "on_hold" : "on_track",
    mine: p.managerId === user.id || p.isMember ? "1" : "0",
    openTasks: p.tasks.open,
    overdueTasks: p.tasks.overdue,
    search: [p.code, p.name, p.partyName, p.managerName, p.location, p.salesOrderNo, p.risk.join(" ")].filter(Boolean).join(" "),
  }));

  return (
    <div>
      <PageHeader
        title="Projects"
        subtitle="Customer and internal projects with phases, tasks, team hours and budget vs actual cost"
        actions={
          <div className="flex flex-wrap gap-2">
            <LinkButton href="/pm" label="Dashboard" variant="secondary" />
            {canWrite && <LinkButton href="/pm/projects/new" label="New project" />}
          </div>
        }
      />

      <KpiGrid cols={4} className="mb-4">
        <KpiCard label="Open projects" value={open.length}
          sub={`${projects.filter((p) => p.status === "ACTIVE").length} active · ${projects.filter((p) => p.status === "COMPLETED").length} completed${awaiting ? ` · ${awaiting} awaiting approval` : ""}`}
          icon={<FolderKanban className="h-5 w-5" />} tone="blue" />
        <KpiCard label="Needs attention" value={atRisk.length} sub="over budget or past the end date" icon={<TriangleAlert className="h-5 w-5" />} tone={atRisk.length ? "red" : "green"} />
        <KpiCard label="Budget (open)" value={fmtMoney(budget)} sub="material + labour + other" icon={<SquareKanban className="h-5 w-5" />} tone="violet" />
        <KpiCard label="Actual cost (open)" value={fmtMoney(actual)} sub={budget > 0 ? `${Math.round((actual / budget) * 100)}% of budget` : "no budget set"}
          icon={<IndianRupee className="h-5 w-5" />} tone={budget > 0 && actual > budget ? "red" : "teal"} />
      </KpiGrid>

      {projects.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <FolderKanban className="mx-auto h-7 w-7 text-slate-400" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No projects yet</p>
          <p className="mt-1 text-sm text-slate-500">Create a project for a customer order or an internal job, plan its phases and tasks, and track hours and cost against its budget.</p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/pm/projects/new" label="New project" /></div>}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/pm/projects/"
          searchKeys={["search"]}
          exportName="projects"
          pageSize={15}
          emptyText="No projects match these filters."
          emptyAction={canWrite ? { href: "/pm/projects/new", label: "New project" } : undefined}
          filters={[
            { key: "status", label: "Status", options: PROJECT_STATUSES.map((s) => ({ value: s, label: PROJECT_STATUS_LABEL[s as ProjectStatusKey] })) },
            { key: "stage", label: "Stage", options: PROJECT_STAGES.map((s) => ({ value: s, label: PROJECT_STAGE_LABELS[s] })) },
            { key: "health", label: "Health", options: [{ value: "attention", label: "Needs attention" }, { value: "on_track", label: "On track" }, { value: "on_hold", label: "On hold" }, { value: "closed", label: "Closed" }] },
            { key: "manager", label: "Manager", options: managers.map((m) => ({ value: m, label: m })) },
            { key: "mine", label: "Mine", options: [{ value: "1", label: "Projects I'm on" }] },
          ]}
          columns={[
            { key: "code", label: "Project", type: "docnum" },
            { key: "name", label: "Name", type: "strong" },
            { key: "customer", label: "Customer" },
            { key: "manager", label: "Manager" },
            { key: "status", label: "Status", type: "status" },
            { key: "stage", label: "Stage", type: "status" },
            { key: "progress", label: "Progress", type: "pct" },
            { key: "endDate", label: "End date", type: "date" },
            { key: "budget", label: "Budget", type: "money" },
            { key: "actual", label: "Actual", type: "money" },
            { key: "usedPct", label: "Used", type: "pct" },
            { key: "overdueTasks", label: "Overdue tasks", type: "num" },
            { key: "healthLabel", label: "Health", type: "badge" },
          ]}
        />
      )}
    </div>
  );
}
