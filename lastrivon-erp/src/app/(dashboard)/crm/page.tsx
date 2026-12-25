import Link from "next/link";
import {
  Activity, AlarmClock, AlertTriangle, BarChart3, CalendarCheck, CalendarClock, CalendarOff, CalendarX2, CheckSquare, Contact, Crown, Flame,
  Handshake, Kanban, ListTodo, PhoneMissed, PieChart, Sparkles, Target, ThumbsDown, TrendingUp, Trophy, UserPlus, Wallet,
} from "lucide-react";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, todayISO } from "@/lib/format";
import { LinkButton, cn } from "@/components/ui";
import {
  AttentionList, BarList, DashHeader, KpiCard, KpiGrid, MiniList, MiniRight, Panel, QuickLinks, breakdown, fmtInrCompact,
  lastMonths, only, pct, type AttentionItem, type BarRow, type QuickLink,
} from "@/components/dash";
import { SERIES, TrendChart } from "@/components/charts";
import {
  ACTIVITY_TYPES, CLOSED_DEAL_STAGES, DEAL_STAGES, LEAD_SOURCES, LEAD_STATUSES, LOST_DEAL_STAGES, OPEN_DEAL_STAGES, OPEN_TASK_STATUSES,
  STALE_LEAD_DAYS, TASK_STATUSES, dealStageLabel, isNewEnquiry, isOpenLeadStatus, leadSourceLabel, leadStatusLabel, lostReasonHistogram,
  priorityLabel,
} from "@/lib/crm";
import { dayBounds, spRecord } from "./_lib/data";

export const dynamic = "force-dynamic";

const ic = "h-4 w-4";
const pi = "h-3.5 w-3.5";
const DAY = 86_400_000;

/** IST calendar month ("2026-12") of an instant. */
const monthKey = (d: Date) => todayISO(d).slice(0, 7);

/**
 * Mapsoft-style CRM dashboard: KPIs, what needs attention today, pipeline / lead / task
 * breakdowns and short lists. Every number links to the matching filtered list.
 * `?scope=me` narrows everything to the signed-in user's leads, deals and tasks.
 */
export default async function CrmDashboardPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm");
  const sp = spRecord(await searchParams);
  const mine = sp.scope === "me";
  const canWrite = can(user.role, "crm", "write");
  const { today, tomorrow, in7, staleBefore } = dayBounds();
  const months = lastMonths(6);
  const curMonth = monthKey(new Date());
  const windowStart = new Date(months[0].start.getTime() - DAY);
  const now = new Date();
  const yearAgo = new Date(now.getTime() - 365 * DAY);
  const monthAgo = new Date(now.getTime() - 30 * DAY);

  const leadWhere = mine ? { ownerId: user.id } : {};
  const dealWhere = mine ? { ownerId: user.id } : {};
  const taskWhere = mine ? { assignedToId: user.id } : {};

  const [leads, openDeals, closedDeals, taskGroups, openTasks, lostDeals, activityGroups] = await Promise.all([
    prisma.lead.findMany({
      where: leadWhere,
      select: {
        id: true, name: true, company: true, status: true, source: true, value: true, rating: true, createdAt: true, updatedAt: true,
        nextFollowUpAt: true, lostReason: true, owner: { select: { name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.deal.findMany({
      where: { ...dealWhere, stage: { in: OPEN_DEAL_STAGES } },
      select: {
        id: true, number: true, name: true, stage: true, value: true, probability: true, expectedCloseDate: true, ownerId: true,
        owner: { select: { name: true } }, party: { select: { name: true } }, lead: { select: { company: true, name: true } },
      },
    }),
    prisma.deal.findMany({
      where: { ...dealWhere, stage: { in: CLOSED_DEAL_STAGES }, closedAt: { gte: windowStart } },
      select: { id: true, stage: true, value: true, closedAt: true },
    }),
    prisma.crmTask.groupBy({ by: ["status"], where: taskWhere, _count: { _all: true } }),
    prisma.crmTask.findMany({
      where: { ...taskWhere, status: { in: OPEN_TASK_STATUSES } },
      select: {
        id: true, subject: true, dueDate: true, priority: true, status: true, assignedTo: { select: { name: true } },
        lead: { select: { name: true } }, deal: { select: { number: true } }, contact: { select: { name: true } }, party: { select: { name: true } },
      },
    }),
    prisma.deal.findMany({
      where: { ...dealWhere, stage: { in: LOST_DEAL_STAGES }, closedAt: { gte: yearAgo } },
      select: { lostReason: true, value: true },
    }),
    prisma.crmActivity.groupBy({
      by: ["type"], where: { at: { gte: monthAgo }, ...(mine ? { userId: user.id } : {}) }, _count: { _all: true },
    }),
  ]);

  // ── Scope-aware hrefs ────────────────────────────────────────────────────────
  const q = (base: string, params: Record<string, string>, ownerKey: "owner" | "assignee" = "owner") => {
    const qs = new URLSearchParams(params);
    if (mine) qs.set(ownerKey, "me");
    const s = qs.toString();
    return s ? `${base}?${s}` : base;
  };
  const leadsHref = (p: Record<string, string> = {}) => q("/crm/leads", p);
  const dealsHref = (p: Record<string, string> = {}) => q("/crm/deals", p);
  const tasksHref = (p: Record<string, string> = {}) => q("/crm/tasks", p, "assignee");

  // ── Leads ────────────────────────────────────────────────────────────────────
  const openLeads = leads.filter((l) => isOpenLeadStatus(l.status));
  const newThisMonth = leads.filter((l) => monthKey(l.createdAt) === curMonth).length;
  const hotOpen = openLeads.filter((l) => l.rating === "HOT").length;
  const followUpsDue = openLeads.filter((l) => l.nextFollowUpAt && l.nextFollowUpAt < tomorrow);
  const followUpsOverdue = followUpsDue.filter((l) => l.nextFollowUpAt! < today).length;
  const stale = leads.filter((l) => l.status === "NOT_CONTACTED" && l.createdAt < staleBefore).length;
  const newEnquiries = leads.filter((l) => isNewEnquiry(l, now)).length;
  const noFollowUp = openLeads.filter((l) => !l.nextFollowUpAt).length;
  const converted = leads.filter((l) => l.status === "CONVERTED").length;
  const deadLeads = leads.filter((l) => l.status === "LOST" || l.status === "NOT_QUALIFIED").length;
  const leadConversion = converted + deadLeads ? pct(converted, converted + deadLeads) : null;

  // ── Deals ────────────────────────────────────────────────────────────────────
  const value = (d: { value: unknown }) => Number(d.value ?? 0);
  const pipelineTotal = openDeals.reduce((s, d) => s + value(d), 0);
  const weighted = openDeals.reduce((s, d) => s + (value(d) * d.probability) / 100, 0);
  const closingSoon = openDeals.filter((d) => d.expectedCloseDate && d.expectedCloseDate >= today && d.expectedCloseDate < in7);
  const pastClose = openDeals.filter((d) => d.expectedCloseDate && d.expectedCloseDate < today);
  const closedThisMonth = closedDeals.filter((d) => d.closedAt && monthKey(d.closedAt) === curMonth);
  const wonThisMonth = closedThisMonth.filter((d) => d.stage === "WON");
  const lostThisMonth = closedThisMonth.filter((d) => d.stage !== "WON");
  const wonValue = wonThisMonth.reduce((s, d) => s + value(d), 0);
  const winRate = closedThisMonth.length ? pct(wonThisMonth.length, closedThisMonth.length) : null;

  // ── Tasks ────────────────────────────────────────────────────────────────────
  const overdueTasks = openTasks.filter((t) => t.dueDate && t.dueDate < today);
  const todayTasks = openTasks.filter((t) => t.dueDate && t.dueDate >= today && t.dueDate < tomorrow);
  const taskCount = (k: string) => taskGroups.find((g) => g.status === k)?._count._all ?? 0;

  // ── Breakdowns ───────────────────────────────────────────────────────────────
  const stageRows: BarRow[] = [
    ...breakdown(openDeals, (d) => d.stage, DEAL_STAGES.filter((s) => OPEN_DEAL_STAGES.includes(s.key)).map((s) => ({ key: s.key, label: s.label, color: s.color })), value)
      .map((r) => ({ ...r, right: fmtInrCompact(r.value), href: dealsHref({ stage: r.key }) })),
    { label: "Won (this month)", value: wonValue, right: fmtInrCompact(wonValue), count: wonThisMonth.length, color: "bg-green-600", href: dealsHref({ stage: "WON", closed: "month" }) },
    {
      label: "Lost (this month)", value: lostThisMonth.reduce((s, d) => s + value(d), 0), right: fmtInrCompact(lostThisMonth.reduce((s, d) => s + value(d), 0)),
      count: lostThisMonth.length, color: "bg-rose-500", href: dealsHref({ stage: "LOST_ANY", closed: "month" }),
    },
  ];
  const leadStatusRows: BarRow[] = breakdown(leads, (l) => l.status, LEAD_STATUSES.map((s) => ({ key: s.key, label: s.label, color: s.color })))
    .map((r) => ({ ...r, href: leadsHref({ status: r.key }) }));
  const leadSourceRows: BarRow[] = breakdown(openLeads, (l) => l.source ?? "OTHER", LEAD_SOURCES.map((s) => ({ key: s.value, label: s.label })), value)
    .filter((r) => r.count)
    .sort((a, b) => Number(b.count) - Number(a.count))
    .map((r) => ({ ...r, value: Number(r.count), right: fmtInrCompact(r.value), href: leadsHref({ source: r.key }) }));
  // Lost reasons over the last 12 months: lost / not-qualified leads (by last update) and lost deals (by close date).
  const lostRows = lostReasonHistogram([
    ...leads
      .filter((l) => (l.status === "LOST" || l.status === "NOT_QUALIFIED") && l.updatedAt >= yearAgo)
      .map((l) => ({ reason: l.lostReason, kind: "lead" as const, value: Number(l.value ?? 0) })),
    ...lostDeals.map((d) => ({ reason: d.lostReason, kind: "deal" as const, value: Number(d.value ?? 0) })),
  ]);
  const lostReasonRows: BarRow[] = lostRows.map((r) => ({
    label: r.label, value: r.count, count: r.count, color: r.key === "-" ? "bg-slate-300" : "bg-rose-400",
    right: [r.leads && `${r.leads} lead${r.leads === 1 ? "" : "s"}`, r.deals && `${r.deals} deal${r.deals === 1 ? "" : "s"}`].filter(Boolean).join(" · "),
  }));
  const activityCount = (k: string) => activityGroups.find((g) => g.type === k)?._count._all ?? 0;
  const activityRows: BarRow[] = ACTIVITY_TYPES
    .map((a) => ({ label: a.value === "NOTE" ? "Note / status change" : a.label, value: activityCount(a.value), count: activityCount(a.value), color: a.value === "NOTE" ? "bg-slate-300" : "bg-sky-500" }))
    .filter((r) => r.count);
  const activityTotal = activityRows.reduce((s, r) => s + r.value, 0);
  const taskRows: BarRow[] = TASK_STATUSES.map((s) => ({
    label: s.label, value: taskCount(s.key), count: taskCount(s.key), color: s.color, href: tasksHref({ status: s.key }),
  }));
  const owners = new Map<string, { label: string; value: number; count: number; weighted: number }>();
  for (const d of openDeals) {
    const key = d.ownerId ? String(d.ownerId) : "none";
    const cur = owners.get(key) ?? { label: d.owner?.name ?? "Unassigned", value: 0, count: 0, weighted: 0 };
    cur.value += value(d);
    cur.weighted += (value(d) * d.probability) / 100;
    cur.count += 1;
    owners.set(key, cur);
  }
  const ownerRows: BarRow[] = [...owners.entries()]
    .sort((a, b) => b[1].value - a[1].value)
    .slice(0, 6)
    .map(([key, o]) => ({ label: o.label, value: o.value, right: fmtInrCompact(o.value), count: o.count, href: `/crm/deals?owner=${key}` }));
  const trend = months.map((m) => {
    const inMonth = closedDeals.filter((d) => d.closedAt && monthKey(d.closedAt) === m.key);
    return {
      label: m.label,
      values: [
        inMonth.filter((d) => d.stage === "WON").reduce((s, d) => s + value(d), 0),
        inMonth.filter((d) => d.stage !== "WON").reduce((s, d) => s + value(d), 0),
      ],
    };
  });

  // ── Lists ────────────────────────────────────────────────────────────────────
  const recentLeads = leads.slice(0, 6);
  const soonDeals = openDeals
    .filter((d) => d.expectedCloseDate)
    .sort((a, b) => a.expectedCloseDate!.getTime() - b.expectedCloseDate!.getTime())
    .slice(0, 6);
  const upcomingTasks = [...openTasks]
    .sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity))
    .slice(0, 6);

  const attention: AttentionItem[] = [
    { title: "Tasks overdue", sub: overdueTasks.length ? "Past the due date — finish or reschedule" : "No overdue tasks", count: overdueTasks.length, icon: <AlarmClock className={ic} />, tone: "red", href: tasksHref({ due: "overdue" }) },
    { title: "Tasks due today", sub: todayTasks.length ? "On today's list" : "Nothing due today", count: todayTasks.length, icon: <CalendarCheck className={ic} />, tone: "amber", href: tasksHref({ due: "today" }) },
    { title: "Lead follow-ups due", sub: followUpsDue.length ? `${followUpsOverdue} already overdue` : "No follow-ups due", count: followUpsDue.length, icon: <CalendarClock className={ic} />, tone: "orange", href: leadsHref({ followup: "due" }) },
    { title: "Open leads without a follow-up", sub: noFollowUp ? "No follow-up date or open dated task — plan the next step" : "Every open lead has a next step", count: noFollowUp, icon: <CalendarOff className={ic} />, tone: "amber", href: leadsHref({ followup: "none" }) },
    { title: `Leads not contacted (> ${STALE_LEAD_DAYS} days)`, sub: stale ? "New enquiries waiting for a first call" : "Every new lead has been contacted", count: stale, icon: <PhoneMissed className={ic} />, tone: "pink", href: leadsHref({ status: "NOT_CONTACTED", stale: "1" }) },
    { title: "Deals closing in 7 days", sub: closingSoon.length ? `${fmtInrCompact(closingSoon.reduce((s, d) => s + value(d), 0))} expected to close` : "No deals due to close this week", count: closingSoon.length, icon: <Handshake className={ic} />, tone: "violet", href: dealsHref({ closing: "7" }) },
    { title: "Deals past close date", sub: pastClose.length ? "Update the stage or the expected date" : "Every open deal is on schedule", count: pastClose.length, icon: <CalendarX2 className={ic} />, tone: "red", href: dealsHref({ closing: "overdue" }) },
  ];

  const quick = only<QuickLink>([
    canWrite && { href: "/crm/leads/new", label: "New lead", icon: <UserPlus className={ic} /> },
    canWrite && { href: "/crm/deals/new", label: "New deal", icon: <Handshake className={ic} /> },
    canWrite && { href: "/crm/tasks/new", label: "New task", icon: <CheckSquare className={ic} /> },
    canWrite && { href: "/crm/contacts/new", label: "New contact", icon: <Contact className={ic} /> },
    { href: dealsHref({ view: "board" }), label: "Pipeline board", icon: <Kanban className={ic} /> },
    { href: tasksHref({ view: "board" }), label: "Task board", icon: <ListTodo className={ic} /> },
  ]);

  const scopeToggle = (
    <div className="inline-flex rounded-lg bg-white p-0.5 text-xs font-medium ring-1 ring-slate-200" role="group" aria-label="Show">
      {[{ v: false, label: "Everyone" }, { v: true, label: "Mine" }].map((o) => (
        <Link key={o.label} href={o.v ? "/crm?scope=me" : "/crm"} aria-current={mine === o.v ? "true" : undefined}
          className={cn("rounded-md px-3 py-1.5", mine === o.v ? "bg-indigo-600 text-white" : "text-slate-600 hover:bg-slate-50")}>
          {o.label}
        </Link>
      ))}
    </div>
  );

  return (
    <div>
      <DashHeader title="CRM dashboard" subtitle={mine ? "Your leads, deals and follow-ups" : "Leads, deals and follow-ups across the sales team"}
        actions={<div className="flex flex-wrap items-center gap-2">{scopeToggle}{canWrite && <LinkButton href="/crm/leads/new" label="+ New lead" />}</div>} />

      <KpiGrid cols={5}>
        <KpiCard label="Open leads" value={openLeads.length} tone="blue" icon={<Target className={ic} />}
          sub={`${newThisMonth} new this month · ${hotOpen} hot`} href={leadsHref()} />
        <KpiCard label="New enquiries" value={newEnquiries} tone={newEnquiries ? "pink" : "slate"} icon={<Sparkles className={ic} />}
          sub={`${newEnquiries} new · not contacted, last ${STALE_LEAD_DAYS} days${stale ? ` · ${stale} older` : ""}`} href={leadsHref({ status: "NEW" })} />
        <KpiCard label="Open pipeline" value={fmtInrCompact(pipelineTotal)} tone="violet" icon={<Wallet className={ic} />}
          sub={`Weighted ${fmtInrCompact(weighted)} · ${openDeals.length} open deal${openDeals.length === 1 ? "" : "s"}`} href={dealsHref({ view: "board" })} />
        <KpiCard label="Won this month" value={fmtInrCompact(wonValue)} tone="green" icon={<Trophy className={ic} />}
          sub={`${wonThisMonth.length} won · ${winRate === null ? "no deals closed yet" : `win rate ${winRate}%`}`} href={dealsHref({ stage: "WON", closed: "month" })} />
        <KpiCard label="Open tasks" value={openTasks.length} tone={overdueTasks.length ? "red" : "teal"} icon={<CheckSquare className={ic} />}
          sub={`${overdueTasks.length} overdue · ${todayTasks.length} due today`} href={tasksHref()} />
      </KpiGrid>

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className={pi} />} tone="orange">
          <AttentionList items={attention} />
        </Panel>
        <Panel title="Deal pipeline by stage" icon={<BarChart3 className={pi} />} tone="violet" className="xl:col-span-2" viewAllHref={dealsHref({ view: "board" })}>
          <BarList rows={stageRows} empty="No open deals yet." />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Open deals by value · count = deals · weighted pipeline {fmtInrCompact(weighted)}</p>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Leads by status" icon={<PieChart className={pi} />} viewAllHref={leadsHref({ status: "ALL" })}>
          <BarList rows={leadStatusRows} empty="No leads yet." />
          <p className="px-3 pb-2 text-[11px] text-slate-400">All leads · conversion {leadConversion === null ? "—" : `${leadConversion}%`} (converted ÷ converted + lost + not qualified)</p>
        </Panel>
        <Panel title="Open leads by source" icon={<Flame className={pi} />} tone="pink">
          <BarList rows={leadSourceRows} empty="No open leads yet." />
          <p className="px-3 pb-2 text-[11px] text-slate-400">count = open leads · amount = expected value</p>
        </Panel>
        <Panel title="Tasks by status" icon={<ListTodo className={pi} />} tone="teal" viewAllHref={tasksHref({ status: "ALL" })}>
          <BarList rows={taskRows} empty="No tasks yet." />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Top owners by open pipeline" icon={<Crown className={pi} />} tone="amber">
          <BarList rows={ownerRows} empty="No open deals yet." />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Open deal value · count = deals</p>
        </Panel>
        <Panel title="Won vs lost — last 6 months" icon={<TrendingUp className={pi} />} tone="green" className="xl:col-span-2" bodyClassName="p-4">
          <TrendChart data={trend} valueFmt={fmtInrCompact} title="Value of deals won and lost per month, last 6 months" empty="No deals closed in the last 6 months."
            series={[{ label: "Won", color: SERIES.positive }, { label: "Lost", color: SERIES.negative }]} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Lost reasons — last 12 months" icon={<ThumbsDown className={pi} />} tone="red" className="xl:col-span-2" viewAllHref={dealsHref({ stage: "LOST_ANY" })}>
          <BarList rows={lostReasonRows} empty="Nothing lost in the last 12 months." />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Lost and not-qualified leads plus lost deals · grouped by the reason given · count = leads + deals</p>
        </Panel>
        <Panel title="Activities — last 30 days" icon={<Activity className={pi} />} tone="teal">
          <BarList rows={activityRows} empty="No calls, meetings or notes logged in the last 30 days." />
          <p className="px-3 pb-2 text-[11px] text-slate-400">{activityTotal} logged{mine ? " by you" : ""} · by type</p>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Recent leads" icon={<Target className={pi} />} viewAllHref={leadsHref({ status: "ALL" })}>
          <MiniList empty="No leads yet — add your first enquiry." items={recentLeads.map((l) => ({
            key: l.id, href: `/crm/leads/${l.id}`, icon: <Target className={ic} />,
            title: l.company ? `${l.name} · ${l.company}` : l.name,
            sub: `${leadStatusLabel(l.status)} · ${leadSourceLabel(l.source)} · ${fmtDate(l.createdAt)}`,
            right: <MiniRight value={l.value ? fmtInrCompact(Number(l.value)) : "—"} sub={l.owner?.name ?? "Unassigned"} />,
          }))} />
        </Panel>
        <Panel title="Deals closing soon" icon={<Handshake className={pi} />} tone="violet" viewAllHref={dealsHref({ closing: "month" })}>
          <MiniList empty="No open deal has an expected close date." items={soonDeals.map((d) => ({
            key: d.id, href: `/crm/deals/${d.id}`, icon: <Handshake className={ic} />,
            title: `${d.number} · ${d.name}`,
            sub: `${d.party?.name ?? d.lead?.company ?? d.lead?.name ?? "No customer"} · closes ${fmtDate(d.expectedCloseDate)}`,
            subTone: d.expectedCloseDate! < today ? "red" : "normal",
            right: <MiniRight value={fmtInrCompact(value(d))} sub={`${dealStageLabel(d.stage)} · ${d.probability}%`} />,
          }))} />
        </Panel>
        <Panel title="Upcoming tasks" icon={<CheckSquare className={pi} />} tone="teal" viewAllHref={tasksHref()}>
          <MiniList empty="No open tasks — nice and clear." items={upcomingTasks.map((t) => {
            const about = t.deal?.number ?? t.lead?.name ?? t.contact?.name ?? t.party?.name;
            return {
              key: t.id, href: `/crm/tasks/${t.id}`, icon: <CheckSquare className={ic} />,
              title: t.subject,
              sub: `${t.dueDate ? (t.dueDate < today ? `Overdue · ${fmtDate(t.dueDate)}` : t.dueDate < tomorrow ? "Due today" : `Due ${fmtDate(t.dueDate)}`) : "No due date"}${about ? ` · ${about}` : ""}`,
              subTone: t.dueDate && t.dueDate < today ? "red" : "normal",
              right: <MiniRight value={priorityLabel(t.priority)} sub={t.assignedTo?.name ?? "Unassigned"} />,
            };
          })} />
        </Panel>
      </div>

      <QuickLinks title="Quick actions" links={quick} />
    </div>
  );
}
