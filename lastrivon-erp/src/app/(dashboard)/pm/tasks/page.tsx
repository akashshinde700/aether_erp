import { CircleAlert, ListChecks, TriangleAlert, User } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { OPEN_PROJECT_STATUSES } from "@/lib/pm";
import { Card, LinkButton, PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { TaskBoard } from "@/components/pm/TaskBoard";
import { listTaskRows, taskFormOptions } from "@/server/api/pm";

export const dynamic = "force-dynamic";

export default async function ProjectTasksPage({ searchParams }: {
  searchParams: Promise<{ view?: string; mine?: string; overdue?: string; projectId?: string }>;
}) {
  const user = await requirePageAccess("pm");
  const sp = await searchParams;
  const [tasks, formProjects] = await Promise.all([
    listTaskRows(user, { project: { status: { in: OPEN_PROJECT_STATUSES } } }),
    taskFormOptions(user),
  ]);
  const open = tasks.filter((t) => ["TODO", "IN_PROGRESS", "BLOCKED"].includes(t.status));
  const projectId = posInt(sp.projectId);

  return (
    <div>
      <PageHeader
        title="Project tasks"
        subtitle="Tasks of every open project — as a list or a board by status. Overdue tasks are highlighted."
        actions={<LinkButton href="/pm/projects" label="Projects" variant="secondary" />}
      />
      <KpiGrid cols={4} className="mb-4">
        <KpiCard label="Open tasks" value={open.length} sub={`${tasks.length - open.length} done or cancelled`} icon={<ListChecks className="h-5 w-5" />} tone="blue" />
        <KpiCard label="Overdue" value={open.filter((t) => t.overdue).length} sub="past the due date" icon={<TriangleAlert className="h-5 w-5" />} tone={open.some((t) => t.overdue) ? "red" : "green"} href="/pm/tasks?overdue=1" />
        <KpiCard label="Blocked" value={open.filter((t) => t.status === "BLOCKED").length} sub="waiting on something" icon={<CircleAlert className="h-5 w-5" />} tone="amber" />
        <KpiCard label="Assigned to me" value={open.filter((t) => t.assigneeId === user.id).length} sub="open" icon={<User className="h-5 w-5" />} tone="teal" href="/pm/tasks?mine=1" />
      </KpiGrid>
      <Card>
        <TaskBoard tasks={tasks} formProjects={formProjects} meId={user.id}
          initialView={sp.view === "board" ? "board" : "list"} initialMine={sp.mine === "1"} initialOverdue={sp.overdue === "1"}
          initialProjectId={projectId ? String(projectId) : ""} />
      </Card>
    </div>
  );
}
