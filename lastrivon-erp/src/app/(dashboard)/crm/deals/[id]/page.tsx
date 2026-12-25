import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CheckSquare, Contact, FileText, Handshake, History, Info, MessageSquarePlus, Pencil, ReceiptText, Star } from "lucide-react";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtMoney } from "@/lib/format";
import { crmCanEdit, dealFinalMessage, dealTypeLabel, isCrmManager, isOpenDealStage, leadSourceLabel } from "@/lib/crm";
import { dealCustomerId, dealFinalSalesOrder } from "@/server/api/crm";
import { ActivityTimeline, type TimelineItem } from "@/components/crm/ActivityTimeline";
import { DealStageBadge, DueChip, OwnerChip } from "@/components/crm/Badges";
import { ContactActions, CrmCard, EmptyHint, InfoList, RecordLink } from "@/components/crm/Detail";
import { LogActivityForm } from "@/components/crm/LogActivityForm";
import { QuickTaskForm } from "@/components/crm/QuickTaskForm";
import { QuotationLinker } from "@/components/crm/QuotationLinker";
import { DealStageStepper } from "@/components/crm/StatusControls";
import { TaskList } from "@/components/crm/TaskList";
import { crmUserOptions, dayBounds, whatsappHref } from "../../_lib/data";

export const dynamic = "force-dynamic";

/** Deal record: stage stepper, quotation, call log + timeline (incl. the lead's history), tasks and the customer's contacts. */
export default async function DealDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("crm");
  const id = posInt((await params).id);
  if (!id) notFound();
  const deal = await prisma.deal.findUnique({
    where: { id },
    include: {
      party: { select: { id: true, code: true, name: true, city: true, phone: true, mobile: true, email: true } },
      lead: { select: { id: true, name: true, company: true, status: true } },
      contact: { select: { id: true, name: true, designation: true, phone: true, email: true } },
      owner: { select: { name: true } },
      quotation: { select: { id: true, number: true, status: true, total: true } },
    },
  });
  if (!deal) notFound();

  const canWrite = can(user.role, "crm", "write");
  const canEdit = canWrite && crmCanEdit(user, deal);
  const canQuote = can(user.role, "quotations", "write");
  const canQuotesRead = can(user.role, "quotations", "read");
  const open = isOpenDealStage(deal.stage);
  const { today } = dayBounds();

  const [activities, tasks, users, contacts, otherDeals, quotations, creator, finalSo, wonForPartyId] = await Promise.all([
    prisma.crmActivity.findMany({
      where: { OR: [{ dealId: id }, ...(deal.leadId ? [{ leadId: deal.leadId, dealId: null }] : [])] },
      include: { user: { select: { name: true } } },
      orderBy: { at: "desc" },
      take: 200,
    }),
    prisma.crmTask.findMany({ where: { dealId: id }, include: { assignedTo: { select: { name: true } } }, orderBy: [{ dueDate: "asc" }] }),
    crmUserOptions(),
    deal.partyId
      ? prisma.contact.findMany({ where: { partyId: deal.partyId }, orderBy: [{ isPrimary: "desc" }, { name: "asc" }], take: 12 })
      : Promise.resolve([]),
    deal.partyId
      ? prisma.deal.findMany({ where: { partyId: deal.partyId, id: { not: id } }, select: { id: true, number: true, name: true, stage: true, value: true }, orderBy: { createdAt: "desc" }, take: 6 })
      : Promise.resolve([]),
    deal.partyId && canQuotesRead
      ? prisma.quotation.findMany({ where: { partyId: deal.partyId }, select: { id: true, number: true, date: true, status: true, total: true }, orderBy: { date: "desc" }, take: 50 })
      : Promise.resolve([]),
    deal.createdById ? prisma.user.findUnique({ where: { id: deal.createdById }, select: { name: true } }) : Promise.resolve(null),
    dealFinalSalesOrder(deal),
    // An older deal without a customer is won for its lead's customer (the stage move adopts it).
    dealCustomerId(deal),
  ]);

  const manager = isCrmManager(user.role);
  const timeline: TimelineItem[] = activities.map((a) => ({
    id: a.id, type: a.type, subject: a.subject, notes: a.notes, outcome: a.outcome, at: a.at, userName: a.user?.name ?? null,
    canDelete: canWrite && (manager || (a.userId !== null && a.userId === user.id)),
    links: a.dealId !== id && deal.lead ? [{ href: `/crm/leads/${deal.lead.id}`, label: "from lead" }] : undefined,
  }));
  const taskRows = tasks
    .sort((a, b) => Number(a.status === "COMPLETED") - Number(b.status === "COMPLETED"))
    .map((t) => ({
      id: t.id, subject: t.subject, status: t.status, priority: t.priority, dueDate: t.dueDate, assignee: t.assignedTo?.name ?? null,
      canEdit: canWrite && crmCanEdit(user, t),
    }));
  const openTasks = taskRows.filter((t) => t.status !== "COMPLETED" && t.status !== "DEFERRED").length;
  const value = Number(deal.value);
  const customerName = deal.party?.name ?? deal.lead?.company ?? deal.lead?.name ?? "No customer";
  const person = deal.contact ?? contacts[0] ?? null;
  // Quoting links the quotation to the deal, so only for users who may change the deal.
  const createQuoteHref = canQuote && canEdit && deal.partyId ? `/quotations/new?partyId=${deal.partyId}&dealId=${deal.id}` : undefined;
  const proformaHref = can(user.role, "proforma-invoices", "write") && deal.partyId && !["LOST", "LOST_TO_COMPETITION"].includes(deal.stage)
    ? `/proforma-invoices/new?dealId=${deal.id}` : undefined;
  const lockedReason = finalSo ? dealFinalMessage(deal.number, finalSo.number) : null;

  return (
    <div>
      <div className="mb-1">
        <Link href="/crm/deals" className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-700">
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> All deals
        </Link>
      </div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-slate-900">{deal.name}</h1>
            <DealStageBadge stage={deal.stage} />
          </div>
          <p className="mt-0.5 text-sm text-slate-500">
            {deal.number} ·{" "}
            {deal.party ? <RecordLink href={`/parties/${deal.party.id}`}>{deal.party.name}</RecordLink> : customerName}
            {" "}· <span className="font-semibold text-slate-700">{fmtMoney(value)}</span> · {deal.probability}% likely
          </p>
          {person && (
            <div className="mt-2">
              <ContactActions phone={person.phone} email={person.email} whatsapp={whatsappHref(person.phone, `Hello ${person.name.split(/\s+/)[0]}, `)} />
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <Link href={`/crm/deals/${deal.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
            </Link>
          )}
          {createQuoteHref && open && !deal.quotation && (
            <Link href={createQuoteHref} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700">
              <FileText className="h-4 w-4" aria-hidden="true" /> Create quotation
            </Link>
          )}
          {proformaHref && (
            <Link href={proformaHref} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <ReceiptText className="h-4 w-4" aria-hidden="true" /> Create proforma invoice
            </Link>
          )}
        </div>
      </div>

      <div className="mb-4 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
        <DealStageStepper id={deal.id} stage={deal.stage} name={deal.name} canEdit={canEdit} hasParty={!!wonForPartyId} lockedReason={lockedReason} />
        {finalSo && can(user.role, "sales-orders", "read") && (
          <p className="mt-1 text-xs"><RecordLink href={`/sales-orders/${finalSo.id}`}>Open sales order {finalSo.number}</RecordLink></p>
        )}
        {!open && (
          <p className="mt-2 text-xs text-slate-500">
            {deal.stage === "WON" ? "Won" : "Closed"}{deal.closedAt ? ` on ${fmtDate(deal.closedAt)}` : ""}
            {deal.competitor ? ` · competitor: ${deal.competitor}` : ""}
            {deal.lostReason ? ` · reason: ${deal.lostReason}` : ""}
          </p>
        )}
      </div>
      {!canEdit && canWrite && (
        <p className="mb-4 rounded-lg bg-amber-50 px-4 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
          This deal belongs to {deal.owner?.name ?? "another user"} — you can log activities and add tasks, but only the owner or a manager can change it.
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          {canWrite && (
            <CrmCard title="Log a call, meeting or note" icon={<MessageSquarePlus className="h-4 w-4" />}>
              <LogActivityForm link={{ dealId: deal.id, partyId: deal.partyId ?? undefined, contactId: deal.contactId ?? undefined }}
                who={person?.name ?? customerName} followUpHint="Creates a follow-up task" />
            </CrmCard>
          )}
          <CrmCard title="Timeline" icon={<History className="h-4 w-4" />} count={timeline.length}>
            <ActivityTimeline items={timeline} />
          </CrmCard>
        </div>

        <div className="space-y-4">
          <CrmCard title="Details" icon={<Info className="h-4 w-4" />}>
            <InfoList items={[
              { label: "Owner", value: <OwnerChip name={deal.owner?.name} /> },
              { label: "Expected close", value: deal.expectedCloseDate ? <DueChip date={deal.expectedCloseDate} today={today} done={!open} /> : open ? <span className="text-slate-400">Not set</span> : null },
              { label: "Value", value: fmtMoney(value) },
              { label: "Weighted", value: open ? fmtMoney((value * deal.probability) / 100) : null },
              { label: "Deal type", value: deal.dealType ? dealTypeLabel(deal.dealType) : null },
              { label: "Source", value: deal.source ? leadSourceLabel(deal.source) : null },
              { label: "Contact", value: deal.contact ? <RecordLink href={`/crm/contacts/${deal.contact.id}`}>{deal.contact.name}{deal.contact.designation ? ` · ${deal.contact.designation}` : ""}</RecordLink> : null, wide: true },
              { label: "Lead", value: deal.lead ? <RecordLink href={`/crm/leads/${deal.lead.id}`}>{deal.lead.name}{deal.lead.company ? ` (${deal.lead.company})` : ""}</RecordLink> : null, wide: true },
              { label: "Notes", value: deal.notes ? <span className="whitespace-pre-line">{deal.notes}</span> : null, wide: true },
              { label: "Created", value: `${fmtDateTime(deal.createdAt)}${creator?.name ? ` by ${creator.name}` : ""}`, wide: true },
            ]} />
          </CrmCard>

          {canQuotesRead && (
            <CrmCard title="Quotation" icon={<FileText className="h-4 w-4" />}>
              {deal.partyId ? (
                <QuotationLinker dealId={deal.id} canEdit={canEdit && !lockedReason} createHref={lockedReason ? undefined : createQuoteHref}
                  current={deal.quotation ? { id: deal.quotation.id, number: deal.quotation.number, status: deal.quotation.status, total: fmtMoney(Number(deal.quotation.total)) } : null}
                  options={quotations.map((q) => ({ value: String(q.id), label: q.number, sub: `${fmtDate(q.date)} · ${q.status.toLowerCase()} · ${fmtMoney(Number(q.total))}` }))} />
              ) : (
                <EmptyHint action={deal.lead && canWrite ? <RecordLink href={`/crm/leads/${deal.lead.id}`}>Convert the lead to a customer</RecordLink> : undefined}>
                  Quotations need a customer account.
                </EmptyHint>
              )}
            </CrmCard>
          )}

          <CrmCard title="Tasks" icon={<CheckSquare className="h-4 w-4" />} count={openTasks}
            actions={canWrite ? <Link href={`/crm/tasks/new?dealId=${deal.id}`} className="text-xs font-medium text-indigo-600 hover:underline">Full form</Link> : undefined}>
            <TaskList tasks={taskRows} today={today} empty="No tasks yet — plan the next step below." />
            {canWrite && <QuickTaskForm link={{ dealId: deal.id, partyId: deal.partyId ?? undefined }} users={users} />}
          </CrmCard>

          {deal.partyId && (
            <CrmCard title="Customer contacts" icon={<Contact className="h-4 w-4" />} count={contacts.length}
              actions={canWrite ? <Link href={`/crm/contacts/new?partyId=${deal.partyId}`} className="text-xs font-medium text-indigo-600 hover:underline">+ Add</Link> : undefined}>
              {contacts.length ? (
                <ul className="divide-y divide-slate-100">
                  {contacts.map((c) => (
                    <li key={c.id} className="py-2">
                      <Link href={`/crm/contacts/${c.id}`} className="flex items-center gap-1 text-sm font-medium text-slate-800 hover:text-indigo-700">
                        {c.name}{c.isPrimary && <Star className="h-3 w-3 fill-amber-400 text-amber-400" aria-label="Primary contact" />}
                      </Link>
                      <p className="text-[11px] text-slate-500">{[c.designation, c.phone, c.email].filter(Boolean).join(" · ") || "No phone or email"}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyHint>No contacts for {deal.party?.name} yet.</EmptyHint>
              )}
            </CrmCard>
          )}

          {otherDeals.length > 0 && (
            <CrmCard title={`Other deals with ${deal.party?.name ?? "this customer"}`} icon={<Handshake className="h-4 w-4" />} count={otherDeals.length}>
              <ul className="divide-y divide-slate-100">
                {otherDeals.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-2 py-2">
                    <Link href={`/crm/deals/${d.id}`} className="min-w-0 truncate text-sm text-slate-800 hover:text-indigo-700">{d.number} · {d.name}</Link>
                    <span className="flex shrink-0 items-center gap-2"><DealStageBadge stage={d.stage} /><span className="text-xs tabular-nums text-slate-600">{fmtMoney(Number(d.value))}</span></span>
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
