import Link from "next/link";
import { CircleCheckBig, Clock, FolderKanban, Gauge, IndianRupee, ListChecks, SquareKanban, Timer, TriangleAlert, Users } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney } from "@/lib/format";
import { fmtHours, weekLabel } from "@/lib/pm";
import { LinkButton, PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid, MiniList, Panel, QuickLinks, fmtInrCompact } from "@/components/dash";
import { pmDashboard } from "@/server/api/pm";

export const dynamic = "force-dynamic";

export default async function PmDashboardPage() {
  const user = await requirePageAccess("pm");
  const canWrite = can(user.role, "pm", "write");
  const d = await pmDashboard(user);
  const approver = d.approvals.length > 0 || user.role === "ADMIN" || user.role === "MANAGER" || d.counts.pendingApprovals > 0;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Project dashboard"
        subtitle="Job costing for customer and internal projects — progress, hours and budget vs actual"
        actions={
          <div className="flex flex-wrap gap-2">
            <LinkButton href="/pm/timesheets" label="My timesheet" variant="secondary" />
            <LinkButton href="/pm/tasks" label="Tasks" variant="secondary" />
            {canWrite && <LinkButton href="/pm/projects/new" label="New project" />}
          </div>
        }
      />

      <KpiGrid cols={5}>
        <KpiCard label="Active projects" value={d.counts.active}
          sub={`${d.counts.planning} planning · ${d.counts.onHold} on hold${d.counts.awaitingApproval ? ` · ${d.counts.awaitingApproval} awaiting approval` : ""}`}
          icon={<FolderKanban className="h-5 w-5" />} tone="blue" href="/pm/projects?status=ACTIVE" />
        <KpiCard label="At risk" value={d.counts.atRisk} sub="over budget or past the end date"
          icon={<TriangleAlert className="h-5 w-5" />} tone={d.counts.atRisk ? "red" : "green"} href="/pm/projects?health=attention" />
        <KpiCard label="Overdue tasks" value={d.counts.overdueTasks} sub={`${d.counts.openTasks} open · ${d.counts.myOpenTasks} mine`}
          icon={<ListChecks className="h-5 w-5" />} tone={d.counts.overdueTasks ? "orange" : "green"} href="/pm/tasks?overdue=1" />
        <KpiCard label="Hours this week" value={fmtHours(d.hours.team)} sub={`mine ${fmtHours(d.hours.mine)} · billable ${fmtHours(d.hours.billable)}`}
          icon={<Timer className="h-5 w-5" />} tone="teal" href="/pm/timesheets" />
        {approver ? (
          <KpiCard label="Waiting for my approval" value={d.counts.pendingApprovals} sub={d.counts.pendingApprovals ? `${fmtHours(d.counts.pendingApprovalHours)} submitted` : "all caught up"}
            icon={<CircleCheckBig className="h-5 w-5" />} tone={d.counts.pendingApprovals ? "amber" : "green"} href="/pm/timesheets?tab=approvals" />
        ) : (
          <KpiCard label="Budget used" value={d.money.usedPct === null ? "—" : `${d.money.usedPct}%`} sub={`${fmtInrCompact(d.money.actualTotal)} of ${fmtInrCompact(d.money.budgetTotal)}`}
            icon={<IndianRupee className="h-5 w-5" />} tone="violet" href="/pm/projects" />
        )}
      </KpiGrid>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Budget vs actual — open projects" icon={<IndianRupee className="h-3.5 w-3.5" />} tone="violet" viewAllHref="/pm/projects" className="lg:col-span-2" bodyClassName="p-4">
          {d.budgetBars.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">No budgets or costs yet. Give projects a budget to compare it with the actual cost.</p>
          ) : (
            <ul className="space-y-3">
              {d.budgetBars.map((b) => {
                const over = b.budget > 0 && b.actual > b.budget;
                const width = b.budget > 0 ? Math.min(100, (b.actual / b.budget) * 100) : 100;
                return (
                  <li key={b.id}>
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                      <Link href={`/pm/projects/${b.id}?tab=costs`} className="min-w-0 truncate font-medium text-slate-800 hover:text-indigo-700">
                        <span className="text-indigo-700">{b.code}</span> · {b.name}
                      </Link>
                      <span className="tabular-nums text-xs text-slate-600">
                        <b className={over ? "text-rose-700" : "text-slate-900"}>{fmtMoney(b.actual)}</b> of {b.budget > 0 ? fmtMoney(b.budget) : "no budget"}
                        {b.usedPct !== null && <span className={over ? "ml-1 text-rose-600" : "ml-1"}>({b.usedPct}%)</span>}
                      </span>
                    </div>
                    <div className="mt-1 h-2.5 overflow-hidden rounded-full bg-slate-100" role="img" aria-label={`${b.code}: ${b.usedPct ?? "no"}% of budget used`}>
                      <div className={`h-full rounded-full ${over ? "bg-rose-500" : (b.usedPct ?? 0) >= 85 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${width}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-4 text-[11px] text-slate-500">Actual = material issued to the project&apos;s jobcards + approved hours × cost rate + expenses booked to the project (before GST).</p>
        </Panel>

        <Panel title="Projects at risk" icon={<TriangleAlert className="h-3.5 w-3.5" />} tone="red" viewAllHref="/pm/projects?health=attention">
          <MiniList empty="No project is over budget or late."
            items={d.atRisk.map((r) => ({ key: r.id, href: `/pm/projects/${r.id}`, title: `${r.code} · ${r.name}`, sub: r.reasons.join(" · "), subTone: "red" as const, right: `${r.progress}%` }))} />
        </Panel>

        <Panel title="Overdue tasks" icon={<Clock className="h-3.5 w-3.5" />} tone="orange" viewAllHref="/pm/tasks?overdue=1">
          <MiniList empty="Nothing overdue."
            items={d.overdue.map((t) => ({
              key: t.id, href: `/pm/projects/${t.projectId}?tab=tasks`, title: t.title,
              sub: `${t.projectCode} · ${t.assigneeName ?? "unassigned"} · due ${fmtDate(t.dueDate)}`, subTone: "red" as const,
            }))} />
        </Panel>

        <Panel title="My open tasks" icon={<ListChecks className="h-3.5 w-3.5" />} tone="blue" viewAllHref="/pm/tasks?mine=1">
          <MiniList empty="No open tasks assigned to you."
            items={d.mine.map((t) => ({
              key: t.id, href: `/pm/projects/${t.projectId}?tab=tasks`, title: t.title,
              sub: `${t.projectCode}${t.dueDate ? ` · due ${fmtDate(t.dueDate)}` : ""}`, subTone: t.overdue ? "red" as const : "normal" as const,
              right: t.status === "IN_PROGRESS" ? "In progress" : t.status === "BLOCKED" ? "Blocked" : "To do",
            }))} />
        </Panel>

        {approver ? (
          <Panel title="Waiting for my approval" icon={<CircleCheckBig className="h-3.5 w-3.5" />} tone="amber" viewAllHref="/pm/timesheets?tab=approvals">
            <MiniList empty="No submitted hours waiting."
              items={d.approvals.map((g) => ({ key: g.key, href: "/pm/timesheets?tab=approvals", title: `${g.userName} · ${g.projectCode}`, sub: weekLabel(g.weekStart), right: fmtHours(g.hours) }))} />
          </Panel>
        ) : (
          <Panel title="Recent projects" icon={<FolderKanban className="h-3.5 w-3.5" />} tone="blue" viewAllHref="/pm/projects">
            <MiniList empty="No projects yet."
              items={d.recent.map((r) => ({ key: r.id, href: `/pm/projects/${r.id}`, title: `${r.code} · ${r.name}`, sub: r.health, right: `${r.progress}%` }))} />
          </Panel>
        )}
      </div>

      <QuickLinks links={[
        { href: "/pm/projects", label: "All projects", icon: <SquareKanban className="h-4 w-4" /> },
        { href: "/pm/tasks?view=board", label: "Task board", icon: <ListChecks className="h-4 w-4" /> },
        { href: "/pm/timesheets", label: "Book my hours", icon: <Timer className="h-4 w-4" /> },
        { href: "/pm/projects?mine=1", label: "My projects", icon: <Users className="h-4 w-4" /> },
        { href: "/jobcards", label: "Jobcards", icon: <Gauge className="h-4 w-4" /> },
      ]} />
    </div>
  );
}
