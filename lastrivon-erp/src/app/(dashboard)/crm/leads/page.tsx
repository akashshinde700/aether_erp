import Link from "next/link";
import type { LeadStatus, Prisma } from "@prisma/client";
import { Target, UserPlus } from "lucide-react";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader, cn } from "@/components/ui";
import { FilterBar, type UrlFilter } from "@/components/crm/FilterBar";
import { QuickLeadForm } from "@/components/crm/QuickLeadForm";
import { LeadStatusControl } from "@/components/crm/StatusControls";
import { DueChip, RatingBadge } from "@/components/crm/Badges";
import {
  LEAD_RATINGS, LEAD_SOURCES, LEAD_STATUSES, LEAD_STATUS_KEYS, OPEN_LEAD_STATUSES, STALE_LEAD_DAYS, crmCanEdit, leadSourceLabel, leadStatusLabel,
  leadStatusOptions, newEnquirySince,
} from "@/lib/crm";
import { crmUserOptions, dayBounds, posIntOrNull, spRecord } from "../_lib/data";

export const dynamic = "force-dynamic";

const FOLLOW_UP = [
  { value: "due", label: "Due (today or earlier)" },
  { value: "overdue", label: "Overdue" },
  { value: "today", label: "Today" },
  { value: "week", label: "Next 7 days" },
  { value: "none", label: "No follow-up set" },
];

/** Lead list: URL filters (dashboard links land here), status strip, quick add and inline status changes. */
export default async function LeadsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm");
  const sp = spRecord(await searchParams);
  const canWrite = can(user.role, "crm", "write");
  const { today, tomorrow, in7, staleBefore } = dayBounds();

  // Every filter except status (the status strip counts within the other filters).
  const base: Prisma.LeadWhereInput[] = [];
  if (sp.source) base.push({ source: sp.source });
  if (sp.rating) base.push({ rating: sp.rating });
  if (sp.owner === "me") base.push({ ownerId: user.id });
  else if (sp.owner === "none") base.push({ ownerId: null });
  else if (posIntOrNull(sp.owner)) base.push({ ownerId: posIntOrNull(sp.owner)! });
  if (sp.followup === "due") base.push({ nextFollowUpAt: { lt: tomorrow } });
  else if (sp.followup === "overdue") base.push({ nextFollowUpAt: { lt: today } });
  else if (sp.followup === "today") base.push({ nextFollowUpAt: { gte: today, lt: tomorrow } });
  else if (sp.followup === "week") base.push({ nextFollowUpAt: { gte: today, lt: in7 } });
  else if (sp.followup === "none") base.push({ nextFollowUpAt: null });
  if (sp.stale === "1") base.push({ status: "NOT_CONTACTED", createdAt: { lt: staleBefore } });

  // "New" enquiries: still Not Contacted and received within the last STALE_LEAD_DAYS days.
  const newWhere: Prisma.LeadWhereInput = { status: "NOT_CONTACTED", createdAt: { gte: newEnquirySince() } };
  const status = sp.status ?? "";
  const statusWhere: Prisma.LeadWhereInput =
    !status || status === "OPEN" ? { status: { in: OPEN_LEAD_STATUSES } }
      : status === "ALL" ? {}
        : status === "NEW" ? newWhere
          : (LEAD_STATUS_KEYS as string[]).includes(status) ? { status: status as LeadStatus }
            : { status: { in: OPEN_LEAD_STATUSES } };

  const [leads, groups, total, users, newCount] = await Promise.all([
    prisma.lead.findMany({
      where: { AND: [...base, statusWhere] },
      include: { owner: { select: { name: true } }, party: { select: { name: true, code: true } } },
      orderBy: [{ createdAt: "desc" }],
      take: 2000,
    }),
    prisma.lead.groupBy({ by: ["status"], where: { AND: base }, _count: { _all: true } }),
    prisma.lead.count(),
    crmUserOptions(),
    prisma.lead.count({ where: { AND: [...base, newWhere] } }),
  ]);
  // Follow-ups logged per lead (calls, meetings, emails, messages, visits; notes and status history don't count).
  const touches = leads.length
    ? await prisma.crmActivity.groupBy({ by: ["leadId"], where: { leadId: { in: leads.map((l) => l.id) }, type: { not: "NOTE" } }, _count: { _all: true } })
    : [];
  const touchCount = new Map(touches.map((t) => [t.leadId, t._count._all]));

  const count = (k: string) => groups.find((g) => g.status === k)?._count._all ?? 0;
  const openCount = OPEN_LEAD_STATUSES.reduce((s, k) => s + count(k), 0);
  const allCount = groups.reduce((s, g) => s + g._count._all, 0);

  const filters: UrlFilter[] = [
    {
      key: "status", label: "Status", allLabel: "Open leads",
      options: [{ value: "ALL", label: "All statuses" }, ...LEAD_STATUSES.map((s) => ({ value: s.key, label: s.label }))],
    },
    { key: "source", label: "Source", options: LEAD_SOURCES.map((s) => ({ value: s.value, label: s.label })) },
    { key: "rating", label: "Rating", options: LEAD_RATINGS.map((r) => ({ value: r.value, label: r.label })) },
    {
      key: "owner", label: "Owner",
      options: [{ value: "me", label: "Me" }, ...users.map((u) => ({ value: u.value, label: u.label })), { value: "none", label: "Unassigned" }],
    },
    { key: "followup", label: "Follow-up", options: FOLLOW_UP },
  ];
  const chips = sp.stale === "1" ? [{ key: "stale", label: `Not contacted for over ${STALE_LEAD_DAYS} days` }] : [];

  const rows = leads.map((l) => ({
    id: l.id,
    number: l.number ?? `#${l.id}`,
    name: l.name,
    company: l.company ?? "-",
    phone: l.phone || l.altPhone || "-",
    email: l.email ?? "",
    city: l.city ?? "",
    requirement: l.requirement ?? "",
    source: leadSourceLabel(l.source),
    value: Number(l.value ?? 0),
    rating: <RatingBadge rating={l.rating} />,
    owner: l.owner?.name ?? "Unassigned",
    followUp: <DueChip date={l.nextFollowUpAt} today={today} done={!OPEN_LEAD_STATUSES.includes(l.status)} />,
    touches: touchCount.get(l.id) ?? 0,
    createdAt: l.createdAt,
    statusText: leadStatusLabel(l.status),
    status: <LeadStatusControl id={l.id} status={l.status} name={l.name} canEdit={canWrite && crmCanEdit(user, l)} options={leadStatusOptions(l.status, user, l)} />,
  }));

  const strip = [
    { key: "", label: "Open", n: openCount, color: "bg-indigo-500" },
    { key: "NEW", label: `New (last ${STALE_LEAD_DAYS} days)`, n: newCount, color: "bg-fuchsia-500" },
    ...LEAD_STATUSES.map((s) => ({ key: s.key, label: s.label, n: count(s.key), color: s.color })),
    { key: "ALL", label: "All", n: allCount, color: "bg-slate-400" },
  ];
  const stripHref = (key: string) => {
    const qs = new URLSearchParams(Object.entries(sp).filter(([k]) => k !== "status"));
    if (key) qs.set("status", key);
    const s = qs.toString();
    return s ? `/crm/leads?${s}` : "/crm/leads";
  };
  const activeStatus = !status || status === "OPEN" ? "" : status;

  return (
    <div>
      <PageHeader title="Leads" subtitle="Enquiries from every source — follow up, qualify, then convert to a customer and deal"
        actions={canWrite ? <LinkButton href="/crm/leads/new" label="+ New lead" /> : undefined} />

      {canWrite && <QuickLeadForm />}

      {total === 0 ? (
        <div className="rounded-xl bg-white px-6 py-12 text-center shadow-sm ring-1 ring-slate-200">
          <Target className="mx-auto h-10 w-10 text-indigo-300" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-800">No leads yet</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">
            Add enquiries from IndiaMART, exhibitions, referrals or phone calls. Each lead gets follow-ups, a call log and a one-click conversion to customer + deal.
          </p>
          {canWrite && (
            <Link href="/crm/leads/new" className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">
              <UserPlus className="h-4 w-4" aria-hidden="true" /> Add your first lead
            </Link>
          )}
        </div>
      ) : (
        <>
          <nav aria-label="Lead status" className="mb-3 flex flex-wrap gap-1.5">
            {strip.map((s) => (
              <Link key={s.key || "open"} href={stripHref(s.key)} aria-current={activeStatus === s.key ? "true" : undefined}
                className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset transition",
                  activeStatus === s.key ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50")}>
                <span className={cn("h-2 w-2 rounded-full", s.color)} aria-hidden="true" />
                {s.label}
                <span className={cn("tabular-nums", activeStatus === s.key ? "text-indigo-100" : "text-slate-400")}>{s.n}</span>
              </Link>
            ))}
          </nav>

          <FilterBar basePath="/crm/leads" filters={filters} values={sp} chips={chips} />

          <DataTable rows={rows} pageSize={25} rowHrefPattern="/crm/leads/" exportName="leads"
            searchKeys={["number", "name", "company", "phone", "email", "city", "requirement", "owner", "source", "statusText"]}
            emptyText="No leads match these filters — clear a filter or pick another status above."
            columns={[
              { key: "number", label: "Number", type: "docnum" },
              { key: "name", label: "Lead", type: "strong" },
              { key: "company", label: "Company" },
              { key: "phone", label: "Phone" },
              { key: "source", label: "Source" },
              { key: "value", label: "Value", type: "money" },
              { key: "rating", label: "Rating" },
              { key: "owner", label: "Owner" },
              { key: "followUp", label: "Follow-up" },
              { key: "touches", label: "Follow-ups logged", type: "num" },
              { key: "createdAt", label: "Created", type: "date" },
              { key: "status", label: "Status" },
            ]} />
        </>
      )}
    </div>
  );
}
