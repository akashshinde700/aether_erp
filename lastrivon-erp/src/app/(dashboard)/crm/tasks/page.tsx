import Link from "next/link";
import type { CrmTaskStatus, Prisma, Priority } from "@prisma/client";
import { CheckSquare } from "lucide-react";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader, cn } from "@/components/ui";
import { TaskBoard, type BoardTask } from "@/components/crm/Boards";
import { DueChip, PriorityBadge } from "@/components/crm/Badges";
import { FilterBar, type UrlFilter } from "@/components/crm/FilterBar";
import { TaskStatusControl } from "@/components/crm/StatusControls";
import {
  OPEN_TASK_STATUSES, PRIORITIES, PRIORITY_KEYS, TASK_STATUSES, TASK_STATUS_KEYS, TASK_TYPES, TASK_TYPE_KEYS, crmCanEdit, isOpenTaskStatus, taskStatusLabel,
  taskTypeLabel,
} from "@/lib/crm";
import { crmUserOptions, dayBounds, instantDaysAgo, posIntOrNull, spRecord } from "../_lib/data";

export const dynamic = "force-dynamic";


type Linked = {
  lead: { id: number; name: string; company: string | null } | null;
  deal: { id: number; number: string; name: string } | null;
  contact: { id: number; name: string } | null;
  party: { id: number; name: string } | null;
};
/** The record a task is about (deal first, then lead, contact, customer). */
function related(t: Linked): { href: string; label: string } | null {
  if (t.deal) return { href: `/crm/deals/${t.deal.id}`, label: `${t.deal.number} · ${t.deal.name}` };
  if (t.lead) return { href: `/crm/leads/${t.lead.id}`, label: `Lead: ${t.lead.name}${t.lead.company ? ` (${t.lead.company})` : ""}` };
  if (t.contact) return { href: `/crm/contacts/${t.contact.id}`, label: `Contact: ${t.contact.name}` };
  if (t.party) return { href: `/parties/${t.party.id}`, label: t.party.name };
  return null;
}

/** CRM tasks: my day (overdue / today), list or board (?view=board), URL filters from the dashboard. */
export default async function TasksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm");
  const sp = spRecord(await searchParams);
  const canWrite = can(user.role, "crm", "write");
  const board = sp.view === "board";
  const { today, tomorrow, in7 } = dayBounds();

  const base: Prisma.CrmTaskWhereInput[] = [];
  if (sp.assignee === "me") base.push({ assignedToId: user.id });
  else if (sp.assignee === "none") base.push({ assignedToId: null });
  else if (posIntOrNull(sp.assignee)) base.push({ assignedToId: posIntOrNull(sp.assignee)! });
  if (sp.created === "me") base.push({ createdById: user.id });
  if (sp.priority && (PRIORITY_KEYS as string[]).includes(sp.priority)) base.push({ priority: sp.priority as Priority });
  if (sp.type && (TASK_TYPE_KEYS as string[]).includes(sp.type)) base.push({ type: sp.type });
  if (sp.due === "overdue") base.push({ dueDate: { lt: today } });
  else if (sp.due === "today") base.push({ dueDate: { gte: today, lt: tomorrow } });
  else if (sp.due === "week") base.push({ dueDate: { gte: today, lt: in7 } });
  else if (sp.due === "upcoming") base.push({ dueDate: { gte: tomorrow } });
  else if (sp.due === "none") base.push({ dueDate: null });

  const status = sp.status ?? "";
  let statusWhere: Prisma.CrmTaskWhereInput;
  if (board) statusWhere = { OR: [{ status: { in: OPEN_TASK_STATUSES } }, { status: { in: ["COMPLETED", "DEFERRED"] }, updatedAt: { gte: instantDaysAgo(14) } }] };
  else if (!status || status === "OPEN") statusWhere = { status: { in: OPEN_TASK_STATUSES } };
  else if (status === "ALL") statusWhere = {};
  else if ((TASK_STATUS_KEYS as string[]).includes(status)) statusWhere = { status: status as CrmTaskStatus };
  else statusWhere = { status: { in: OPEN_TASK_STATUSES } };

  const [tasks, users, mineOpen] = await Promise.all([
    prisma.crmTask.findMany({
      where: { AND: [...base, statusWhere] },
      include: {
        assignedTo: { select: { name: true } },
        lead: { select: { id: true, name: true, company: true } }, deal: { select: { id: true, number: true, name: true } },
        contact: { select: { id: true, name: true } }, party: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 2000,
    }),
    crmUserOptions(),
    prisma.crmTask.findMany({ where: { assignedToId: user.id, status: { in: OPEN_TASK_STATUSES } }, select: { dueDate: true } }),
  ]);
  // Open first, then by due date (undated last).
  tasks.sort((a, b) => {
    const ao = isOpenTaskStatus(a.status), bo = isOpenTaskStatus(b.status);
    if (ao !== bo) return ao ? -1 : 1;
    return (a.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER);
  });

  const myOverdue = mineOpen.filter((t) => t.dueDate && t.dueDate < today).length;
  const myToday = mineOpen.filter((t) => t.dueDate && t.dueDate >= today && t.dueDate < tomorrow).length;

  const filters: UrlFilter[] = [
    ...(board ? [] : [{
      key: "status", label: "Status", allLabel: "Open tasks",
      options: [{ value: "ALL", label: "All statuses" }, ...TASK_STATUSES.map((s) => ({ value: s.key, label: s.label }))],
    }]),
    { key: "due", label: "Due", options: [
      { value: "overdue", label: "Overdue" }, { value: "today", label: "Today" }, { value: "week", label: "Next 7 days" },
      { value: "upcoming", label: "Tomorrow onwards" }, { value: "none", label: "No due date" },
    ] },
    { key: "assignee", label: "Assigned to", options: [{ value: "me", label: "Me" }, ...users.map((u) => ({ value: u.value, label: u.label })), { value: "none", label: "Unassigned" }] },
    { key: "priority", label: "Priority", options: PRIORITIES.map((p) => ({ value: p.value, label: p.label })) },
    { key: "type", label: "Type", options: TASK_TYPES.map((t) => ({ value: t.value, label: t.label })) },
  ];
  const chips = sp.created === "me" ? [{ key: "created", label: "Created by me" }] : [];
  const views = [{ value: "", label: "List" }, { value: "board", label: "Board" }];

  const quick = [
    { label: `My overdue (${myOverdue})`, href: "/crm/tasks?assignee=me&due=overdue", active: sp.assignee === "me" && sp.due === "overdue" && !board, tone: myOverdue ? "text-rose-700" : "" },
    { label: `My tasks today (${myToday})`, href: "/crm/tasks?assignee=me&due=today", active: sp.assignee === "me" && sp.due === "today" && !board, tone: myToday ? "text-amber-700" : "" },
    { label: `All my open tasks (${mineOpen.length})`, href: "/crm/tasks?assignee=me", active: sp.assignee === "me" && !sp.due && !sp.status && !board, tone: "" },
    { label: "Tasks I created", href: "/crm/tasks?created=me&status=ALL", active: sp.created === "me", tone: "" },
  ];

  const header = (
    <PageHeader title={board ? "Task board" : "Tasks"} subtitle="Calls to make, quotes to send, visits to plan — for the whole sales team"
      actions={canWrite ? <LinkButton href="/crm/tasks/new" label="+ New task" /> : undefined} />
  );
  const quickNav = (
    <nav aria-label="My tasks" className="mb-3 flex flex-wrap gap-1.5">
      {quick.map((q) => (
        <Link key={q.href} href={q.href} aria-current={q.active ? "true" : undefined}
          className={cn("rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset", q.active ? "bg-indigo-600 text-white ring-indigo-600" : cn("bg-white ring-slate-200 hover:bg-slate-50", q.tone || "text-slate-600"))}>
          {q.label}
        </Link>
      ))}
    </nav>
  );

  if (board) {
    const cards: BoardTask[] = tasks.map((t) => ({
      id: t.id, subject: t.subject, status: t.status, priority: t.priority, dueDate: t.dueDate ? t.dueDate.toISOString() : null,
      assignee: t.assignedTo?.name ?? null, link: related(t), canEdit: canWrite && crmCanEdit(user, t),
      overdue: isOpenTaskStatus(t.status) && !!t.dueDate && t.dueDate < today,
      dueToday: isOpenTaskStatus(t.status) && !!t.dueDate && t.dueDate >= today && t.dueDate < tomorrow,
    }));
    return (
      <div>
        {header}
        {quickNav}
        <FilterBar basePath="/crm/tasks" filters={filters} values={sp} views={views} chips={chips} />
        <p className="mb-2 text-[11px] text-slate-400">Drag a card to change its status. Completed and deferred columns show the last 14 days.</p>
        <TaskBoard tasks={cards} />
      </div>
    );
  }

  const rows = tasks.map((t) => {
    const rel = related(t);
    const open = isOpenTaskStatus(t.status);
    return {
      id: t.id,
      subject: t.subject,
      type: taskTypeLabel(t.type),
      status: <TaskStatusControl id={t.id} status={t.status} canEdit={canWrite && crmCanEdit(user, t)} />,
      statusText: taskStatusLabel(t.status),
      priority: <PriorityBadge priority={t.priority} />,
      priorityText: t.priority,
      due: <DueChip date={t.dueDate} today={today} done={!open} />,
      assignee: t.assignedTo?.name ?? "Unassigned",
      related: rel ? <Link href={rel.href} className="text-xs font-medium text-indigo-600 hover:underline">{rel.label}</Link> : <span className="text-slate-300">-</span>,
      relatedText: rel?.label ?? "",
      description: t.description ?? "",
    };
  });

  return (
    <div>
      {header}
      {quickNav}
      <FilterBar basePath="/crm/tasks" filters={filters} values={sp} views={views} chips={chips} />
      {tasks.length === 0 && !base.length && !sp.status ? (
        <div className="rounded-xl bg-white px-6 py-12 text-center shadow-sm ring-1 ring-slate-200">
          <CheckSquare className="mx-auto h-10 w-10 text-emerald-300" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-800">No open tasks</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">Plan follow-up calls, quotations and visits as tasks — they show up on the dashboard on their due date.</p>
          {canWrite && <div className="mt-4"><LinkButton href="/crm/tasks/new" label="+ New task" /></div>}
        </div>
      ) : (
        <DataTable rows={rows} pageSize={25} rowHrefPattern="/crm/tasks/" exportName="crm-tasks"
          searchKeys={["subject", "type", "statusText", "priorityText", "assignee", "relatedText", "description"]}
          emptyText="No tasks match these filters."
          columns={[
            { key: "subject", label: "Task", type: "strong" },
            { key: "type", label: "Type" },
            { key: "status", label: "Status" },
            { key: "priority", label: "Priority" },
            { key: "due", label: "Due" },
            { key: "assignee", label: "Assigned to" },
            { key: "related", label: "Related to" },
          ]} />
      )}
    </div>
  );
}
