import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, ArrowLeft, CheckSquare, FileText, Handshake, History, Info, MessageSquarePlus, Pencil, Plus } from "lucide-react";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtMoney } from "@/lib/format";
import { stateName } from "@/lib/partyMaster";
import { crmCanEdit, dealStageLabel, isCrmManager, isOpenDealStage, isOpenLeadStatus, leadQuoteHref, leadSourceLabel, leadStatusOptions } from "@/lib/crm";
import { crmMatches } from "@/server/api/ext/crm";
import { ActivityTimeline, type TimelineItem } from "@/components/crm/ActivityTimeline";
import { DealStageBadge, DueChip, OwnerChip, RatingBadge } from "@/components/crm/Badges";
import { ConvertLeadDialog } from "@/components/crm/ConvertLeadDialog";
import { ContactActions, CrmCard, EmptyHint, InfoList, RecordLink } from "@/components/crm/Detail";
import { LogActivityForm } from "@/components/crm/LogActivityForm";
import { QuickTaskForm } from "@/components/crm/QuickTaskForm";
import { LeadStatusControl } from "@/components/crm/StatusControls";
import { TaskList } from "@/components/crm/TaskList";
import { crmUserOptions, customerOptions, dayBounds, supplierOptions, whatsappHref } from "../../_lib/data";

export const dynamic = "force-dynamic";

/** Lead record: contact actions, status, call log + timeline, tasks, deals, duplicates and conversion. */
export default async function LeadDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("crm");
  const id = posInt((await params).id);
  if (!id) notFound();
  const lead = await prisma.lead.findUnique({
    where: { id },
    include: {
      owner: { select: { id: true, name: true } },
      party: { select: { id: true, code: true, name: true } },
      deals: { select: { id: true, number: true, name: true, stage: true, value: true, probability: true, expectedCloseDate: true }, orderBy: { createdAt: "desc" } },
    },
  });
  if (!lead) notFound();

  const canWrite = can(user.role, "crm", "write");
  const canEdit = canWrite && crmCanEdit(user, lead);
  const open = isOpenLeadStatus(lead.status);
  const { today } = dayBounds();
  const dealIds = lead.deals.map((d) => d.id);

  // Linking a supplier while converting makes it a customer too, so only for users who may edit parties.
  const canUpgradeSupplier = open && canEdit && can(user.role, "parties", "write");
  const [activities, tasks, users, customers, creator, matches, suppliers] = await Promise.all([
    prisma.crmActivity.findMany({
      where: { OR: [{ leadId: id }, ...(dealIds.length ? [{ dealId: { in: dealIds } }] : [])] },
      include: { user: { select: { name: true } }, deal: { select: { id: true, number: true } } },
      orderBy: { at: "desc" },
      take: 200,
    }),
    prisma.crmTask.findMany({
      where: { leadId: id },
      include: { assignedTo: { select: { name: true } }, deal: { select: { id: true, number: true } } },
      orderBy: [{ completedAt: "asc" }, { dueDate: "asc" }],
    }),
    crmUserOptions(),
    open && canEdit ? customerOptions() : Promise.resolve([]),
    lead.createdById ? prisma.user.findUnique({ where: { id: lead.createdById }, select: { name: true } }) : Promise.resolve(null),
    open ? crmMatches({ phone: lead.phone ?? "", altPhone: lead.altPhone ?? "", email: lead.email ?? "" }, id) : Promise.resolve(null),
    canUpgradeSupplier ? supplierOptions() : Promise.resolve([]),
  ]);

  // A customer with the same company name, or one sharing the phone / email, is the likely match when converting.
  const companyKey = (lead.company ?? "").trim().toLowerCase();
  const sameName = companyKey ? customers.find((c) => c.label.trim().toLowerCase() === companyKey) : undefined;
  const sameContact = matches?.parties.find((p) => customers.some((c) => c.value === String(p.id)));
  const suggestedPartyId = lead.partyId ?? (sameName ? Number(sameName.value) : sameContact?.id ?? null);

  const manager = isCrmManager(user.role);
  const timeline: TimelineItem[] = activities.map((a) => ({
    id: a.id, type: a.type, subject: a.subject, notes: a.notes, outcome: a.outcome, at: a.at, userName: a.user?.name ?? null,
    canDelete: canWrite && (manager || (a.userId !== null && a.userId === user.id)),
    links: a.deal && a.leadId !== id ? [{ href: `/crm/deals/${a.deal.id}`, label: a.deal.number }] : undefined,
  }));
  const taskRows = tasks
    .sort((a, b) => Number(a.status === "COMPLETED") - Number(b.status === "COMPLETED"))
    .map((t) => ({
      id: t.id, subject: t.subject, status: t.status, priority: t.priority, dueDate: t.dueDate, assignee: t.assignedTo?.name ?? null,
      canEdit: canWrite && crmCanEdit(user, t),
      linkLabel: t.deal ? t.deal.number : undefined, linkHref: t.deal ? `/crm/deals/${t.deal.id}` : undefined,
    }));
  const openTasks = taskRows.filter((t) => t.status !== "COMPLETED" && t.status !== "DEFERRED").length;
  const dupLeads = matches?.leads ?? [];
  const dupContacts = matches?.contacts ?? [];
  const dupParties = (matches?.parties ?? []).filter((p) => p.id !== lead.partyId);
  const hasDups = dupLeads.length + dupContacts.length + dupParties.length > 0;
  const firstName = lead.name.split(/\s+/)[0];
  const touchPoints = activities.filter((a) => a.leadId === id && a.type !== "NOTE").length;
  // After conversion the enquiry is quoted straight from here: on its open deal (linked after saving), else for its customer.
  // A lead converted to a deal only (no customer yet) is still quoted through that deal.
  const openDeal = lead.deals.find((d) => isOpenDealStage(d.stage));
  const quoteHref = can(user.role, "quotations", "write") ? leadQuoteHref(lead, openDeal?.id ?? null) : null;
  const followUpHint = open ? "Sets the next follow-up: the earlier of this date and the lead's open tasks"
    : lead.status === "CONVERTED" ? "Creates a follow-up task on the lead's deal" : undefined;

  return (
    <div>
      <div className="mb-1">
        <Link href="/crm/leads" className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-700">
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> All leads
        </Link>
      </div>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-bold text-slate-900">{lead.name}</h1>
            <LeadStatusControl id={lead.id} status={lead.status} name={lead.name} canEdit={canEdit} options={leadStatusOptions(lead.status, user, lead)} />
            <RatingBadge rating={lead.rating} />
          </div>
          <p className="mt-0.5 text-sm text-slate-500">
            {[lead.designation, lead.company].filter(Boolean).join(" · ") || "No company"} · Lead {lead.number ?? `#${lead.id}`} · {leadSourceLabel(lead.source)}
          </p>
          <div className="mt-2">
            <ContactActions phone={lead.phone || lead.altPhone} email={lead.email}
              whatsapp={whatsappHref(lead.phone || lead.altPhone, `Hello ${firstName}, `)} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <Link href={`/crm/leads/${lead.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
            </Link>
          )}
          {canWrite && lead.status !== "LOST" && (
            <Link href={`/crm/deals/new?leadId=${lead.id}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              <Plus className="h-4 w-4" aria-hidden="true" /> Deal
            </Link>
          )}
          {quoteHref && (
            <Link href={quoteHref} data-testid="lead-quote"
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700">
              <FileText className="h-4 w-4" aria-hidden="true" /> Quote
            </Link>
          )}
          {open && canEdit && (
            <ConvertLeadDialog leadId={lead.id} leadName={lead.name} company={lead.company} value={Number(lead.value ?? 0)}
              requirement={lead.requirement} customers={customers} suppliers={suppliers} suggestedPartyId={suggestedPartyId} />
          )}
        </div>
      </div>

      {lead.status === "CONVERTED" && (
        <div className="mb-4 rounded-lg bg-indigo-50 px-4 py-3 text-sm text-indigo-900 ring-1 ring-indigo-200">
          Converted {lead.convertedAt ? `on ${fmtDate(lead.convertedAt)}` : ""}
          {lead.party && <> to customer <RecordLink href={`/parties/${lead.party.id}`}>{lead.party.name} ({lead.party.code})</RecordLink></>}
          {lead.deals[0] && <> · deal <RecordLink href={`/crm/deals/${lead.deals[0].id}`}>{lead.deals[0].number}</RecordLink></>}.
          Follow-ups continue on the deal.
        </div>
      )}
      {(lead.status === "LOST" || lead.status === "NOT_QUALIFIED") && lead.lostReason && (
        <div className="mb-4 rounded-lg bg-slate-100 px-4 py-3 text-sm text-slate-700 ring-1 ring-slate-200">
          <span className="font-semibold">Reason:</span> {lead.lostReason}
        </div>
      )}
      {!canEdit && canWrite && (
        <p className="mb-4 rounded-lg bg-amber-50 px-4 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
          This lead belongs to {lead.owner?.name ?? "another user"} — you can log activities and add tasks, but only the owner or a manager can change it.
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          {canWrite && (
            <CrmCard title="Log a call, meeting or note" icon={<MessageSquarePlus className="h-4 w-4" />}>
              <LogActivityForm link={{ leadId: lead.id }} who={lead.name} followUpHint={followUpHint} />
            </CrmCard>
          )}
          <CrmCard title="Timeline" icon={<History className="h-4 w-4" />} count={timeline.length}>
            <ActivityTimeline items={timeline} />
          </CrmCard>
        </div>

        <div className="space-y-4">
          <CrmCard title="Details" icon={<Info className="h-4 w-4" />}>
            <InfoList items={[
              { label: "Owner", value: <OwnerChip name={lead.owner?.name} /> },
              { label: "Next follow-up", value: lead.nextFollowUpAt ? <DueChip date={lead.nextFollowUpAt} today={today} done={!open} /> : open ? <span className="text-slate-400">Not set</span> : null },
              { label: "Opportunity value", value: lead.value ? fmtMoney(Number(lead.value)) : null },
              { label: "Annual revenue", value: lead.annualRevenue ? fmtMoney(Number(lead.annualRevenue)) : null },
              { label: "Last contacted", value: lead.lastContactedAt ? fmtDateTime(lead.lastContactedAt) : open ? <span className="text-slate-400">Never</span> : null },
              { label: "Follow-ups logged", value: touchPoints ? `${touchPoints} (calls, meetings, emails, visits)` : open ? <span className="text-slate-400">None yet</span> : null },
              { label: "Requirement", value: lead.requirement, wide: true },
              { label: "Phone", value: lead.phone },
              { label: "Alternate phone", value: lead.altPhone },
              { label: "Email", value: lead.email },
              { label: "Website", value: lead.website },
              { label: "Industry", value: lead.industry },
              { label: "City / state", value: [lead.city, stateName(lead.stateCode)].filter(Boolean).join(", ") },
              { label: "Address", value: lead.address, wide: true },
              { label: "Customer", value: lead.party ? <RecordLink href={`/parties/${lead.party.id}`}>{lead.party.name}</RecordLink> : null },
              { label: "Notes", value: lead.notes ? <span className="whitespace-pre-line">{lead.notes}</span> : null, wide: true },
              { label: "Created", value: `${fmtDateTime(lead.createdAt)}${creator?.name ? ` by ${creator.name}` : ""}`, wide: true },
            ]} />
          </CrmCard>

          <CrmCard title="Tasks" icon={<CheckSquare className="h-4 w-4" />} count={openTasks}
            actions={canWrite ? <Link href={`/crm/tasks/new?leadId=${lead.id}`} className="text-xs font-medium text-indigo-600 hover:underline">Full form</Link> : undefined}>
            <TaskList tasks={taskRows} today={today} empty="No tasks yet — plan the next step below." />
            {canWrite && <QuickTaskForm link={{ leadId: lead.id }} users={users} />}
          </CrmCard>

          <CrmCard title="Deals" icon={<Handshake className="h-4 w-4" />} count={lead.deals.length}
            actions={canWrite && lead.status !== "LOST" ? <Link href={`/crm/deals/new?leadId=${lead.id}`} className="text-xs font-medium text-indigo-600 hover:underline">+ New deal</Link> : undefined}>
            {lead.deals.length ? (
              <ul className="divide-y divide-slate-100">
                {lead.deals.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-2 py-2">
                    <div className="min-w-0">
                      <Link href={`/crm/deals/${d.id}`} className="block truncate text-sm font-medium text-slate-800 hover:text-indigo-700">{d.number} · {d.name}</Link>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-500">
                        <DealStageBadge stage={d.stage} /> {d.expectedCloseDate && <span>closes {fmtDate(d.expectedCloseDate)}</span>}
                      </div>
                    </div>
                    <span className="shrink-0 text-sm font-semibold tabular-nums text-slate-800" title={dealStageLabel(d.stage)}>{fmtMoney(Number(d.value))}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyHint>{open ? "Convert the lead (or add a deal) when there is a real opportunity." : "No deals from this lead."}</EmptyHint>
            )}
          </CrmCard>

          {hasDups && (
            <CrmCard title="Possible duplicates" icon={<AlertTriangle className="h-4 w-4 text-amber-500" />} className="ring-amber-200">
              <ul className="space-y-1.5 text-xs text-slate-700">
                {dupLeads.map((d) => (
                  <li key={`l${d.id}`}>Lead <RecordLink href={`/crm/leads/${d.id}`}>{d.name}{d.company ? ` (${d.company})` : ""}</RecordLink> · same {d.matchedOn}{d.ownerName ? ` · ${d.ownerName}` : ""}</li>
                ))}
                {dupParties.map((p) => (
                  <li key={`p${p.id}`}>Customer <RecordLink href={`/parties/${p.id}`}>{p.name}</RecordLink>{p.sub ? ` — ${p.sub}` : ""} · same {p.matchedOn}</li>
                ))}
                {dupContacts.map((c) => (
                  <li key={`c${c.id}`}>Contact <RecordLink href={`/crm/contacts/${c.id}`}>{c.name}</RecordLink>{c.sub ? ` at ${c.sub}` : ""} · same {c.matchedOn}</li>
                ))}
              </ul>
              <p className="mt-2 text-[11px] text-slate-400">Already a customer? Convert this lead and link that customer instead of creating a new one.</p>
            </CrmCard>
          )}
        </div>
      </div>
    </div>
  );
}
