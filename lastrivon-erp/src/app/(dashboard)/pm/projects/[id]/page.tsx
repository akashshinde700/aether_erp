import Link from "next/link";
import { notFound } from "next/navigation";
import { Clock, IndianRupee, ListChecks, Lock, Target, Timer, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { PRIORITY_LABEL, TIMESHEET_STATUS_LABEL, fmtHours, isProjectOpen, type PriorityKey, type TimesheetStatusKey } from "@/lib/pm";
import { Badge, Card, PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DataTable } from "@/components/DataTable";
import { ProjectStepper } from "@/components/pm/ProjectStepper";
import { ProjectActions } from "@/components/pm/ProjectActions";
import { ProjectTabs } from "@/components/pm/ProjectTabs";
import { GanttBars } from "@/components/pm/GanttBars";
import { PhasePanel } from "@/components/pm/PhasePanel";
import { BudgetBars } from "@/components/pm/BudgetBars";
import { TaskBoard, type TaskItem } from "@/components/pm/TaskBoard";
import { MembersPanel } from "@/components/pm/MembersPanel";
import { ExpenseLinkPanel, JobcardLinkPanel } from "@/components/pm/LinkPanels";
import { ApprovalPanel } from "@/components/pm/ApprovalPanel";
import { ClosureChecklist } from "@/components/pm/ClosureChecklist";
import { LinkedDocuments } from "@/components/pm/LinkedDocuments";
import { AuditHistory } from "@/components/AuditHistory";
import { openableProjectHrefs } from "@/lib/projectLinkScope";
import { getProjectDetail, memberCandidates, projectDocuments, taskFormOptions } from "@/server/api/pm";

export const dynamic = "force-dynamic";

const TABS = ["overview", "tasks", "team", "time", "jobcards", "costs", "documents", "history"] as const;
type Tab = (typeof TABS)[number];

export default async function ProjectPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; view?: string }>;
}) {
  const user = await requirePageAccess("pm");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const sp = await searchParams;
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as Tab) : "overview";
  const d = await getProjectDetail(id, user);
  if (!d) notFound();
  const p = d.project;
  const open = isProjectOpen(p.status);
  const base = `/pm/projects/${p.id}`;
  const a = d.actual;
  const totalBudget = p.budget.total;
  const openTasks = d.tasks.filter((t) => ["TODO", "IN_PROGRESS", "BLOCKED"].includes(t.status));
  const overdue = d.tasks.filter((t) => t.overdue);
  const doneTasks = d.tasks.filter((t) => t.status === "DONE").length;
  const liveTasks = d.tasks.filter((t) => t.status !== "CANCELLED").length;
  const canBook = can(user.role, "timesheets", "write") && d.access.member && open;

  const [formProjects, candidates, docs] = await Promise.all([
    tab === "tasks" ? taskFormOptions(user, [p.id]) : Promise.resolve([]),
    tab === "team" && d.access.manage && open ? memberCandidates(p.id) : Promise.resolve([]),
    tab === "documents" ? projectDocuments(p.id, user) : Promise.resolve([]),
  ]);
  // The document links the active tab renders, filtered once to the ones the viewer can open (the
  // page's module and the record's row scope); the others show as plain text.
  const soHref = p.salesOrderId ? `/sales-orders/${p.salesOrderId}` : null;
  const jobcardHref = (id: number) => `/jobcards/${id}`;
  const materialDocHref = (m: { source: string; docId: number }) => (m.source === "ISSUE_SLIP" ? `/issue-slips/${m.docId}` : `/production/${m.docId}`);
  const invoiceHref = (id: number) => `/invoices/${id}`;
  const openHrefs = await openableProjectHrefs(user,
    tab === "overview" ? [soHref, ...(d.closure?.checks.flatMap((c) => c.refs.map((r) => r.href)) ?? [])]
      : tab === "jobcards" ? d.jobcards.map((j) => jobcardHref(j.id))
        : tab === "costs" ? [...d.material.flatMap((m) => [materialDocHref(m), jobcardHref(m.jobcardId)]), ...d.invoices.map((i) => invoiceHref(i.id))]
          : tab === "documents" ? docs.flatMap((s) => s.rows.map((r) => r.href))
            : []);
  const linkable = (href: string | null): href is string => href !== null && openHrefs.has(href);
  const costingLink = d.access.costing
    ? <Link href={`/project-costing/${p.id}`} className="text-xs font-semibold text-indigo-600 hover:text-indigo-800">Project costing</Link>
    : null;
  const extraBudget = p.budgetMachine + p.budgetOverhead;

  const taskItems: TaskItem[] = d.tasks.map((t) => ({
    ...t, projectId: p.id, projectCode: p.code, projectName: p.name,
    phaseName: d.phases.find((ph) => ph.id === t.phaseId)?.name ?? null,
    canEdit: open && d.access.editTasks,
  }));

  return (
    <div>
      <PageHeader
        title={`${p.code} · ${p.name}`}
        subtitle={[p.partyName ?? "Internal project", p.managerName ? `Manager ${p.managerName}` : "No manager", p.location].filter(Boolean).join(" · ")}
        actions={<ProjectActions id={p.id} code={p.code} actions={d.actions} canEdit={d.access.manage && open} />}
      />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <ProjectStepper stage={p.stage} approved={Boolean(p.approvedAt)} heldFrom={d.heldFrom} />
        <Badge status={p.priority} label={`${PRIORITY_LABEL[p.priority as PriorityKey] ?? p.priority} priority`} />
        {open && <Badge status={d.risk.length ? "OVERDUE" : "ACTIVE"} label={d.health} />}
      </div>

      {p.closedAt && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700 ring-1 ring-inset ring-slate-200" role="status">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            Closed on {fmtDate(p.closedAt)}{p.closedByName ? ` by ${p.closedByName}` : ""}{p.closeReason ? ` — ${p.closeReason}` : ""}.
            The project is frozen: it can no longer be reopened or changed.
          </span>
        </div>
      )}

      {d.risk.length > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-inset ring-rose-200" role="status">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Needs attention: {d.risk.join(" · ")}</span>
        </div>
      )}

      <KpiGrid cols={5} className="mb-4">
        <KpiCard label="Progress" value={`${d.progress}%`} sub={`${doneTasks}/${liveTasks} tasks done`} icon={<Target className="h-5 w-5" />} tone="blue" href={`${base}?tab=tasks`} />
        <KpiCard label="Actual cost" value={fmtMoney(a.total)}
          sub={totalBudget > 0 ? `of ${fmtMoney(totalBudget)} budget (${Math.round((a.total / totalBudget) * 100)}%)` : "no budget set"}
          icon={<IndianRupee className="h-5 w-5" />} tone={totalBudget > 0 && a.total > totalBudget ? "red" : "violet"} href={`${base}?tab=costs`} />
        <KpiCard label="Approved hours" value={fmtHours(a.approvedHours)} sub={`${fmtHours(a.pendingHours)} awaiting · ${fmtHours(a.draftHours)} draft`}
          icon={<Timer className="h-5 w-5" />} tone="teal" href={`${base}?tab=time`} />
        {p.contractValue > 0 ? (
          <KpiCard label="Margin so far" value={fmtMoney(d.margin ?? 0)} sub={`contract ${fmtMoney(p.contractValue)} · invoiced ${fmtMoney(d.invoicedTaxable)}`}
            icon={<IndianRupee className="h-5 w-5" />} tone={(d.margin ?? 0) < 0 ? "red" : "green"} href={`${base}?tab=costs`} />
        ) : (
          <KpiCard label="Invoiced" value={fmtMoney(d.invoicedTaxable)} sub="taxable value" icon={<IndianRupee className="h-5 w-5" />} tone="green" href={`${base}?tab=costs`} />
        )}
        <KpiCard label="Open tasks" value={openTasks.length} sub={overdue.length ? `${overdue.length} overdue` : "none overdue"}
          icon={<ListChecks className="h-5 w-5" />} tone={overdue.length ? "orange" : "slate"} href={`${base}?tab=tasks`} />
      </KpiGrid>

      <ProjectTabs base={base} active={tab} tabs={[
        { key: "overview", label: "Overview" },
        { key: "tasks", label: "Tasks", count: openTasks.length, alert: overdue.length > 0 },
        { key: "team", label: "Team", count: d.members.length },
        { key: "time", label: "Timesheets", count: d.timesheets.filter((t) => t.status === "SUBMITTED").length, alert: d.timesheets.some((t) => t.status === "SUBMITTED") },
        { key: "jobcards", label: "Jobcards", count: d.jobcards.length },
        { key: "costs", label: "Budget vs actual" },
        { key: "documents", label: "Linked documents" },
        { key: "history", label: "History" },
      ]} />

      {tab === "overview" && (
        <div className="space-y-4">
          <Card title="Timeline">
            <GanttBars today={d.today} projectStart={p.startDate} projectEnd={p.revisedEndDate || p.endDate}
              phases={d.phases.map((ph) => ({ id: ph.id, name: ph.name, startDate: ph.startDate, endDate: ph.endDate, status: ph.status, progress: ph.progress, late: ph.late }))}
              tasks={d.tasks.map((t) => ({ id: t.id, title: t.title, phaseId: t.phaseId, startDate: t.startDate, dueDate: t.dueDate, status: t.status, overdue: t.overdue }))} />
          </Card>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card title={`Approval — ${p.stageLabel}`}>
              <ApprovalPanel p={p} approvalRequired={d.access.approvalRequired} canDecide={d.access.approveProject} selfSubmitted={d.access.selfSubmitted} />
            </Card>
            {d.closure ? (
              <Card title="Closure checklist">
                <ClosureChecklist closure={d.closure} completed={p.status === "COMPLETED"} openHrefs={openHrefs} />
              </Card>
            ) : (
              <Card title="Closure checklist">
                <p className="text-sm text-slate-500">
                  {d.closureError ? `The checklist could not be loaded (${d.closureError}). Completing and closing still run every check.`
                    : p.closedAt ? "The project is closed — every check passed when it was closed."
                    : p.status === "CANCELLED" ? "The project was cancelled — there is nothing to close."
                      : "The checklist starts once the project is running: open tasks, work orders, hours, quality, dispatch and billing are checked before it can be completed and closed."}
                </p>
              </Card>
            )}
          </div>
          <Card title="Phases">
            <PhasePanel projectId={p.id} canManage={d.access.manage} projectOpen={open}
              phases={d.phases.map((ph) => ({ ...ph }))} />
          </Card>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Card title="Details" className="lg:col-span-2">
              <DetailGrid items={[
                { label: "Customer", value: p.partyName ?? "Internal" },
                { label: "Sales order", value: !p.salesOrderId ? "—"
                  : linkable(soHref) ? <Link href={soHref} className="text-indigo-700 hover:underline">{p.salesOrderNo}</Link>
                    : <span className="text-slate-800">{p.salesOrderNo ?? "—"}</span> },
                { label: "Manager", value: p.managerName ?? "—" },
                { label: "Location", value: p.location ?? "—" },
                { label: "Start", value: fmtDate(p.startDate) },
                { label: "End", value: p.revisedEndDate
                  ? <span><span className="font-semibold text-amber-800">{fmtDate(p.revisedEndDate)}</span> <span className="text-xs text-slate-500">(revised from {fmtDate(p.endDate)})</span></span>
                  : fmtDate(p.endDate) },
                ...(p.baseline ? [{ label: "Baseline", value: `${fmtDate(p.baseline.startDate)} → ${fmtDate(p.baseline.endDate)}` }] : []),
                { label: "Started", value: p.startedAt ? fmtDate(p.startedAt) : "—" },
                { label: "Completed", value: p.completedAt ? fmtDate(p.completedAt) : "—" },
                ...(p.closedAt ? [{ label: "Closed", value: `${fmtDate(p.closedAt)}${p.closedByName ? ` · ${p.closedByName}` : ""}` }] : []),
                { label: "Contract value", value: fmtMoney(p.contractValue) },
                ...(extraBudget > 0 ? [{ label: "Machine / overhead budget", value: `${fmtMoney(p.budgetMachine)} / ${fmtMoney(p.budgetOverhead)}` }] : []),
              ]} />
              {p.description && <p className="mt-4 whitespace-pre-line border-t border-slate-100 pt-3 text-sm text-slate-600">{p.description}</p>}
            </Card>
            <Card title="Budget vs actual" actions={
              <span className="flex gap-3">
                {costingLink}
                <Link href={`${base}?tab=costs`} className="text-xs font-semibold text-indigo-600 hover:text-indigo-800">Details</Link>
              </span>}>
              <BudgetBars rows={d.budgetRows} compact />
            </Card>
          </div>
        </div>
      )}

      {tab === "tasks" && (
        <Card>
          <TaskBoard tasks={taskItems} formProjects={formProjects} meId={user.id} fixedProjectId={p.id} showProject={false}
            groupByPhase phases={d.phases.map((ph) => ({ id: ph.id, name: ph.name }))} initialView={sp.view === "board" ? "board" : "list"} />
        </Card>
      )}

      {tab === "team" && (
        <Card title="Team">
          <MembersPanel projectId={p.id} members={d.members} candidates={candidates} canManage={d.access.manage} projectOpen={open} showRates={d.access.showRates} />
        </Card>
      )}

      {tab === "time" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-indigo-50/60 px-4 py-3 text-sm text-slate-600 ring-1 ring-indigo-100">
            <span className="flex items-center gap-2"><Clock className="h-4 w-4 text-indigo-600" aria-hidden="true" />
              Approved hours × the member&apos;s cost rate are the labour cost. Hours are booked on the weekly timesheet.
            </span>
            <span className="flex gap-3">
              {canBook && <Link href="/pm/timesheets" className="font-semibold text-indigo-700 hover:underline">Book my hours</Link>}
              {d.access.approve && a.pendingHours > 0 && <Link href="/pm/timesheets?tab=approvals" className="font-semibold text-indigo-700 hover:underline">Approve {fmtHours(a.pendingHours)}</Link>}
            </span>
          </div>
          <Card title="Hours by person">
            <LineTable
              columns={[{ label: "Person" }, { label: "Approved" }, { label: "Awaiting approval" }, { label: "Draft" }, { label: "Billable" }, ...(d.access.showRates ? [{ label: "Labour cost" }] : [])]}
              rows={d.labour.map((l) => ({
                key: l.userId,
                cells: [l.name, fmtHours(l.approvedHours), l.pendingHours ? fmtHours(l.pendingHours) : "—", l.draftHours ? fmtHours(l.draftHours) : "—",
                  l.billableHours ? fmtHours(l.billableHours) : "—", ...(d.access.showRates ? [fmtMoney(l.cost)] : [])],
              }))} />
          </Card>
          <Card title="Time entries">
            <DataTable
              rows={d.timesheets.map((t) => ({
                id: t.id, date: t.date, person: t.userName, work: [t.phase, t.task].filter(Boolean).join(" · ") || "General", hours: t.hours,
                billable: t.billable ? "Billable" : "-", status: t.status, statusLabel: TIMESHEET_STATUS_LABEL[t.status as TimesheetStatusKey],
                notes: t.rejectReason ? `${t.notes ?? ""}${t.notes ? " — " : ""}Rejected: ${t.rejectReason}` : t.notes ?? "", cost: t.cost ?? 0,
              }))}
              searchKeys={["person", "work", "notes"]}
              dateRangeKey="date"
              exportName={`${p.code}-timesheets`}
              pageSize={15}
              syncUrl={false}
              emptyText="No hours booked yet."
              filters={[{ key: "status", label: "Status", options: Object.entries(TIMESHEET_STATUS_LABEL).map(([value, label]) => ({ value, label })) }]}
              columns={[
                { key: "date", label: "Date", type: "date" },
                { key: "person", label: "Person", type: "strong" },
                { key: "work", label: "Phase / task" },
                { key: "hours", label: "Hours", type: "qty" },
                { key: "billable", label: "Billable" },
                { key: "status", label: "Status", type: "status" },
                { key: "notes", label: "Notes" },
                ...(d.access.showRates ? [{ key: "cost", label: "Cost", type: "money" as const }] : []),
              ]}
            />
          </Card>
        </div>
      )}

      {tab === "jobcards" && (
        <Card title="Jobcards">
          <JobcardLinkPanel projectId={p.id} code={p.code} jobcards={d.jobcards} canManage={d.access.manage} projectOpen={open} showMoney openHrefs={[...openHrefs]} />
        </Card>
      )}

      {tab === "costs" && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Card title="Budget vs actual" className="lg:col-span-2" actions={costingLink}>
              <BudgetBars rows={d.budgetRows} />
              {extraBudget > 0 && (
                <p className="mt-4 text-xs text-slate-500">
                  Machine budget {fmtMoney(p.budgetMachine)} and overhead budget {fmtMoney(p.budgetOverhead)} are tracked in project costing
                  {d.access.costing ? <> — <Link href={`/project-costing/${p.id}`} className="font-semibold text-indigo-700 hover:underline">open it</Link></> : null}.
                </p>
              )}
              {(a.unvaluedItems > 0 || a.uncostedHours > 0) && (
                <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-inset ring-amber-200">
                  {a.unvaluedItems > 0 && `${a.unvaluedItems} issued item${a.unvaluedItems === 1 ? " has" : "s have"} no rate (no accepted GRN, purchase rate or standard cost) and count as ₹0. `}
                  {a.uncostedHours > 0 && `${fmtHours(a.uncostedHours)} of approved hours carry no cost rate.`}
                </p>
              )}
            </Card>
            <Card title="Revenue">
              <DetailGrid items={[
                { label: "Contract value", value: fmtMoney(p.contractValue) },
                { label: "Invoiced (taxable)", value: fmtMoney(d.invoicedTaxable) },
                { label: "Actual cost", value: fmtMoney(a.total) },
                { label: "Margin so far", value: d.margin === null ? "—" : <span className={d.margin < 0 ? "text-rose-700" : "text-emerald-700"}>{fmtMoney(d.margin)}</span> },
              ]} />
              {d.invoices.length > 0 && (
                <ul className="mt-4 space-y-1 border-t border-slate-100 pt-3 text-xs">
                  {d.invoices.map((i) => (
                    <li key={i.id} className="flex justify-between gap-2">
                      {linkable(invoiceHref(i.id))
                        ? <Link href={invoiceHref(i.id)} className="font-medium text-indigo-700 hover:underline">{i.number}</Link>
                        : <span className="font-medium text-slate-800">{i.number}</span>}
                      <span className="text-slate-500">{fmtDate(i.date)}</span>
                      <span className="tabular-nums">{fmtMoney(i.taxable)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
          <Card title={`Material — ${fmtMoney(a.material)}`}>
            <p className="mb-3 text-xs text-slate-500">Issue slips to the project&apos;s jobcards (net of returns) and production consumption from a store, valued at the GRN weighted average rate (else the purchase rate or standard cost).</p>
            <LineTable
              columns={[{ label: "Document" }, { label: "Jobcard" }, { label: "Item" }, { label: "Qty" }, { label: "Rate" }, { label: "Value" }]}
              rows={d.material.map((m) => ({
                key: `${m.source}-${m.docId}-${m.itemId}`,
                cells: [
                  linkable(materialDocHref(m))
                    ? <Link key="doc" href={materialDocHref(m)} className="text-indigo-700 hover:underline">{m.docNo}</Link>
                    : <span key="doc" className="text-slate-800">{m.docNo}</span>,
                  linkable(jobcardHref(m.jobcardId))
                    ? <Link key="jc" href={jobcardHref(m.jobcardId)} className="text-indigo-700 hover:underline">{m.jobcardNo}</Link>
                    : <span key="jc" className="text-slate-800">{m.jobcardNo}</span>,
                  <span key="item"><span className="font-medium">{m.itemCode}</span> {m.itemName}</span>,
                  `${fmtQty(m.qty)}${m.uom ? ` ${m.uom}` : ""}`,
                  m.rate > 0 ? fmtMoney(m.rate) : <span key="rate" className="text-amber-700">no rate</span>,
                  fmtMoney(m.value),
                ],
              }))} />
          </Card>
          <Card title={`Labour — ${fmtMoney(a.labour)}`}>
            <p className="mb-3 text-xs text-slate-500">Approved hours × the cost rate booked with each entry.</p>
            <LineTable
              columns={[{ label: "Person" }, { label: "Approved hours" }, ...(d.access.showRates ? [{ label: "Rate" }, { label: "Cost" }] : [])]}
              rows={d.labour.filter((l) => l.approvedHours > 0).map((l) => ({
                key: l.userId,
                cells: [l.name, fmtHours(l.approvedHours), ...(d.access.showRates ? [
                  l.rate !== null ? fmtMoney(l.rate) : l.mixedRates ? "mixed" : <span key="rate" className="text-amber-700">not set</span>,
                  fmtMoney(l.cost),
                ] : [])],
              }))} />
          </Card>
          <Card title={`Other — ${fmtMoney(a.other)}`}>
            <ExpenseLinkPanel projectId={p.id} code={p.code} expenses={d.other} canLink={d.access.manage && d.access.expenses} projectOpen={open} />
          </Card>
        </div>
      )}

      {tab === "documents" && (
        <Card title="Linked documents">
          <LinkedDocuments sections={docs} openHrefs={openHrefs} />
        </Card>
      )}

      {tab === "history" && (
        <AuditHistory entity="Project" id={p.id} title="Project history" />
      )}
    </div>
  );
}
