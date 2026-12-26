import Link from "next/link";
import type { ReactElement } from "react";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { crmCanEdit, isCrmManager, taskStatusLabel, taskTypeLabel } from "@/lib/crm";
import { CrmForm } from "@/components/crm/CrmForm";
import { DeleteButton } from "@/components/crm/DeleteButton";
import { CrmCard, InfoList, RecordLink } from "@/components/crm/Detail";
import { DueChip, OwnerChip, PriorityBadge, TaskStatusBadge } from "@/components/crm/Badges";
import { TaskStatusControl } from "@/components/crm/StatusControls";
import { contactOptions, crmUserOptions, customerOptions, dateInput, dayBounds, dealOptions, leadOptions } from "../../_lib/data";
import { taskSections } from "../../_lib/forms";

export const dynamic = "force-dynamic";

/** A CRM task: edit form for the assignee / creator / managers, read-only card for everyone else. */
export default async function TaskPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("crm");
  const id = posInt((await params).id);
  if (!id) notFound();
  const task = await prisma.crmTask.findUnique({
    where: { id },
    include: {
      assignedTo: { select: { name: true } },
      lead: { select: { id: true, name: true, company: true } }, deal: { select: { id: true, number: true, name: true } },
      contact: { select: { id: true, name: true } }, party: { select: { id: true, name: true } },
    },
  });
  if (!task) notFound();

  const canWrite = can(user.role, "crm", "write");
  const canEdit = canWrite && crmCanEdit(user, task);
  const canDelete = canWrite && (isCrmManager(user.role) || task.createdById === user.id);
  const creator = task.createdById ? await prisma.user.findUnique({ where: { id: task.createdById }, select: { name: true } }) : null;
  const { today } = dayBounds();
  const done = task.status === "COMPLETED" || task.status === "DEFERRED";

  const related = [
    task.deal && { label: "Deal", value: <RecordLink href={`/crm/deals/${task.deal.id}`}>{task.deal.number} · {task.deal.name}</RecordLink>, wide: true },
    task.lead && { label: "Lead", value: <RecordLink href={`/crm/leads/${task.lead.id}`}>{task.lead.name}{task.lead.company ? ` (${task.lead.company})` : ""}</RecordLink>, wide: true },
    task.contact && { label: "Contact", value: <RecordLink href={`/crm/contacts/${task.contact.id}`}>{task.contact.name}</RecordLink>, wide: true },
    task.party && { label: "Customer", value: <RecordLink href={`/parties/${task.party.id}`}>{task.party.name}</RecordLink>, wide: true },
  ].filter((x): x is { label: string; value: ReactElement; wide: boolean } => !!x);

  const meta = (
    <CrmCard title="About this task">
      <div className="mb-3 flex items-center gap-2">
        <TaskStatusControl id={task.id} status={task.status} canEdit={canEdit} />
      </div>
      <InfoList cols={1} items={[
        ...related,
        { label: "Created", value: `${fmtDateTime(task.createdAt)}${creator?.name ? ` by ${creator.name}` : ""}` },
        { label: "Completed", value: task.completedAt ? fmtDateTime(task.completedAt) : null },
      ]} />
      {canDelete && (
        <div className="mt-4 border-t border-slate-100 pt-3">
          <DeleteButton endpoint={`/api/crm-tasks/${task.id}`} confirm={`Delete the task "${task.subject}"?`} redirectTo="/crm/tasks" label="Delete task" />
        </div>
      )}
    </CrmCard>
  );

  const back = (
    <div className="mb-1">
      <Link href="/crm/tasks" className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-700">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> All tasks
      </Link>
    </div>
  );

  if (!canEdit) {
    return (
      <div>
        {back}
        <div className="mb-5 flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-bold text-slate-900">{task.subject}</h1>
          <TaskStatusBadge status={task.status} />
          <PriorityBadge priority={task.priority} />
        </div>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_18rem]">
          <CrmCard title="Task">
            <InfoList items={[
              { label: "Type", value: taskTypeLabel(task.type) },
              { label: "Assigned to", value: <OwnerChip name={task.assignedTo?.name} /> },
              { label: "Due", value: task.dueDate ? <DueChip date={task.dueDate} today={today} done={done} /> : "No due date" },
              { label: "Start", value: task.startDate ? fmtDate(task.startDate) : null },
              { label: "Status", value: taskStatusLabel(task.status) },
              { label: "Description", value: task.description ? <span className="whitespace-pre-line">{task.description}</span> : null, wide: true },
            ]} />
            {canWrite && <p className="mt-4 text-xs text-slate-400">Only the assignee, the creator or a manager can change this task.</p>}
          </CrmCard>
          <aside className="space-y-4">{meta}</aside>
        </div>
      </div>
    );
  }

  const [users, leads, deals, contacts, customers] = await Promise.all([
    crmUserOptions(), leadOptions([task.leadId]), dealOptions([task.dealId]), contactOptions(), customerOptions(),
  ]);
  return (
    <div>
      {back}
      <CrmForm
        title={task.subject}
        subtitle={task.dueDate ? `Due ${fmtDate(task.dueDate)}${!done && task.dueDate < today ? " — overdue" : ""}` : "No due date"}
        endpoint={`/api/crm-tasks/${task.id}`}
        method="PUT"
        sections={taskSections({ users, leads, deals, contacts, customers })}
        initial={{
          subject: task.subject, type: task.type, description: task.description, priority: task.priority, status: task.status,
          startDate: dateInput(task.startDate), dueDate: dateInput(task.dueDate), assignedToId: task.assignedToId,
          leadId: task.leadId, dealId: task.dealId, contactId: task.contactId, partyId: task.partyId,
        }}
        successHref={`/crm/tasks/${task.id}`}
        cancelHref="/crm/tasks"
        submitLabel="Save changes"
        aside={meta}
      />
    </div>
  );
}
