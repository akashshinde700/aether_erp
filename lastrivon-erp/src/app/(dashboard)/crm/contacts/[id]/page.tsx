import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CheckSquare, Handshake, History, Info, MessageSquarePlus, Pencil, Star } from "lucide-react";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDateTime, fmtMoney } from "@/lib/format";
import { crmCanEdit, isCrmManager } from "@/lib/crm";
import { ActivityTimeline, type TimelineItem } from "@/components/crm/ActivityTimeline";
import { DealStageBadge, OwnerChip } from "@/components/crm/Badges";
import { ContactActions, CrmCard, EmptyHint, InfoList, RecordLink } from "@/components/crm/Detail";
import { LogActivityForm } from "@/components/crm/LogActivityForm";
import { QuickTaskForm } from "@/components/crm/QuickTaskForm";
import { TaskList } from "@/components/crm/TaskList";
import { crmUserOptions, dayBounds, whatsappHref } from "../../_lib/data";

export const dynamic = "force-dynamic";

/** Contact record: call / WhatsApp / email, call log, tasks and the deals this person is on. */
export default async function ContactDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("crm");
  const id = posInt((await params).id);
  if (!id) notFound();
  const contact = await prisma.contact.findUnique({
    where: { id },
    include: { party: { select: { id: true, code: true, name: true, city: true } }, owner: { select: { name: true } } },
  });
  if (!contact) notFound();

  const canWrite = can(user.role, "crm", "write");
  const canEdit = canWrite && crmCanEdit(user, contact);
  const { today } = dayBounds();
  const [activities, tasks, deals, users, colleagues] = await Promise.all([
    prisma.crmActivity.findMany({
      where: { contactId: id },
      include: { user: { select: { name: true } }, deal: { select: { id: true, number: true } } },
      orderBy: { at: "desc" },
      take: 200,
    }),
    prisma.crmTask.findMany({ where: { contactId: id }, include: { assignedTo: { select: { name: true } } }, orderBy: [{ dueDate: "asc" }] }),
    prisma.deal.findMany({ where: { contactId: id }, select: { id: true, number: true, name: true, stage: true, value: true }, orderBy: { createdAt: "desc" } }),
    crmUserOptions(),
    contact.partyId
      ? prisma.contact.findMany({ where: { partyId: contact.partyId, id: { not: id } }, select: { id: true, name: true, designation: true, isPrimary: true }, orderBy: [{ isPrimary: "desc" }, { name: "asc" }], take: 10 })
      : Promise.resolve([]),
  ]);

  const manager = isCrmManager(user.role);
  const timeline: TimelineItem[] = activities.map((a) => ({
    id: a.id, type: a.type, subject: a.subject, notes: a.notes, outcome: a.outcome, at: a.at, userName: a.user?.name ?? null,
    canDelete: canWrite && (manager || (a.userId !== null && a.userId === user.id)),
    links: a.deal ? [{ href: `/crm/deals/${a.deal.id}`, label: a.deal.number }] : undefined,
  }));
  const taskRows = tasks
    .sort((a, b) => Number(a.status === "COMPLETED") - Number(b.status === "COMPLETED"))
    .map((t) => ({
      id: t.id, subject: t.subject, status: t.status, priority: t.priority, dueDate: t.dueDate, assignee: t.assignedTo?.name ?? null,
      canEdit: canWrite && crmCanEdit(user, t),
    }));
  const company = contact.party?.name ?? contact.company;

  return (
    <div>
      <div className="mb-1">
        <Link href="/crm/contacts" className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-700">
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> All contacts
        </Link>
      </div>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-900">
            {contact.name}
            {contact.isPrimary && <Star className="h-4 w-4 fill-amber-400 text-amber-400" aria-label="Primary contact" />}
          </h1>
          <p className="mt-0.5 text-sm text-slate-500">
            {[contact.designation, contact.department].filter(Boolean).join(" · ") || "Contact"}
            {company && <> at {contact.party ? <RecordLink href={`/parties/${contact.party.id}`}>{contact.party.name}</RecordLink> : company}</>}
          </p>
          <div className="mt-2">
            <ContactActions phone={contact.phone || contact.altPhone} email={contact.email}
              whatsapp={whatsappHref(contact.phone || contact.altPhone, `Hello ${contact.name.split(/\s+/)[0]}, `)} />
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {canEdit && (
            <Link href={`/crm/contacts/${contact.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
            </Link>
          )}
          {canWrite && contact.partyId && (
            <Link href={`/crm/deals/new?partyId=${contact.partyId}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Handshake className="h-4 w-4" aria-hidden="true" /> New deal
            </Link>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          {canWrite && (
            <CrmCard title="Log a call, meeting or note" icon={<MessageSquarePlus className="h-4 w-4" />}>
              <LogActivityForm link={{ contactId: contact.id, partyId: contact.partyId ?? undefined }} who={contact.name} followUpHint="Creates a follow-up task" />
            </CrmCard>
          )}
          <CrmCard title="Timeline" icon={<History className="h-4 w-4" />} count={timeline.length}>
            <ActivityTimeline items={timeline} />
          </CrmCard>
        </div>
        <div className="space-y-4">
          <CrmCard title="Details" icon={<Info className="h-4 w-4" />}>
            <InfoList items={[
              { label: "Phone", value: contact.phone },
              { label: "Alternate phone", value: contact.altPhone },
              { label: "Email", value: contact.email, wide: true },
              { label: "City", value: contact.city ?? contact.party?.city },
              { label: "Owner", value: <OwnerChip name={contact.owner?.name} /> },
              { label: "Customer code", value: contact.party?.code },
              { label: "Notes", value: contact.notes ? <span className="whitespace-pre-line">{contact.notes}</span> : null, wide: true },
              { label: "Added", value: fmtDateTime(contact.createdAt), wide: true },
            ]} />
          </CrmCard>
          <CrmCard title="Tasks" icon={<CheckSquare className="h-4 w-4" />} count={taskRows.filter((t) => t.status !== "COMPLETED").length}>
            <TaskList tasks={taskRows} today={today} empty="No tasks for this contact." />
            {canWrite && <QuickTaskForm link={{ contactId: contact.id, partyId: contact.partyId ?? undefined }} users={users} />}
          </CrmCard>
          <CrmCard title="Deals" icon={<Handshake className="h-4 w-4" />} count={deals.length}>
            {deals.length ? (
              <ul className="divide-y divide-slate-100">
                {deals.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-2 py-2">
                    <Link href={`/crm/deals/${d.id}`} className="min-w-0 truncate text-sm text-slate-800 hover:text-indigo-700">{d.number} · {d.name}</Link>
                    <span className="flex shrink-0 items-center gap-2"><DealStageBadge stage={d.stage} /><span className="text-xs tabular-nums text-slate-600">{fmtMoney(Number(d.value))}</span></span>
                  </li>
                ))}
              </ul>
            ) : <EmptyHint>Not on any deal yet.</EmptyHint>}
          </CrmCard>
          {colleagues.length > 0 && (
            <CrmCard title={`Others at ${contact.party?.name ?? "this customer"}`} count={colleagues.length}>
              <ul className="space-y-1.5">
                {colleagues.map((c) => (
                  <li key={c.id} className="flex items-center gap-1 text-sm">
                    <RecordLink href={`/crm/contacts/${c.id}`}>{c.name}</RecordLink>
                    {c.isPrimary && <Star className="h-3 w-3 fill-amber-400 text-amber-400" aria-label="Primary contact" />}
                    {c.designation && <span className="text-xs text-slate-500">· {c.designation}</span>}
                  </li>
                ))}
              </ul>
            </CrmCard>
          )}
        </div>
      </div>
    </div>
  );
}
