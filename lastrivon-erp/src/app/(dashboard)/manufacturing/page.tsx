import {
  AlertTriangle, BarChart3, CalendarClock, CheckCircle2, ClipboardCheck, ClipboardList, Cog, Factory, FileStack,
  Hammer, Layers, PauseCircle, PlusCircle, ShieldAlert, ShieldCheck, Truck, Users, Wrench, XCircle,
} from "lucide-react";
import { can, canCreateJobcard } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate, fmtQty } from "@/lib/format";
import { LinkButton } from "@/components/ui";
import {
  AttentionList, BarList, DashHeader, KpiCard, KpiGrid, MiniList, MiniRight, Panel, QuickLinks, only,
  type AttentionItem, type QuickLink,
} from "@/components/dash";
import { SERIES, StackedBar, TrendChart } from "@/components/charts";
import { loadManufacturingDashboard } from "@/lib/dashboards/manufacturing";
import { daysFromToday } from "@/lib/dashboards/period";

export const dynamic = "force-dynamic";

const ic = "h-4 w-4";
const pi = "h-3.5 w-3.5";

function dueLabel(d: Date | null): { text: string; late: boolean } {
  if (!d) return { text: "No end date", late: false };
  const n = daysFromToday(d);
  if (n < 0) return { text: `${-n} day${n === -1 ? "" : "s"} late`, late: true };
  if (n === 0) return { text: "Due today", late: false };
  return { text: `Due in ${n} day${n === 1 ? "" : "s"}`, late: false };
}

function qtyProgress(produced: unknown, ordered: unknown): string {
  return `${fmtQty(Number(produced ?? 0))} / ${fmtQty(Number(ordered ?? 0))}`;
}

/** Mapsoft-style manufacturing dashboard; every figure is row-scoped for PE / DH users. */
export default async function ManufacturingDashboardPage() {
  const user = await requirePageAccess("analytics-production");
  const role = user.role;
  const r = (m: string) => can(role, m, "read");
  const w = (m: string) => can(role, m, "write");
  const d = await loadManufacturingDashboard(user);
  const { kpi, attention: a, quality12: q } = d;
  const jcHref = r("jobcards") ? "/jobcards" : undefined;
  // The jobcard list reads ?due= / ?status=, so each tile opens the rows it counts (d.links, d.byStatus[].href).
  const jcList = (href: string) => (r("jobcards") ? href : undefined);
  const jcDetail = (id: number) => (r("jobcards") ? `/jobcards/${id}` : undefined);
  const scoped = role === "PROJECT_ENGINEER" || role === "DEPARTMENT_HEAD";

  const attention = only<AttentionItem>([
    { title: "Overdue jobcards", sub: "Open past their end date", count: a.overdue, icon: <CalendarClock className={ic} />, tone: "red", href: jcList(d.links.overdue) },
    { title: "Jobcards on hold", sub: "Paused — check material, drawings or approvals", count: a.onHold, icon: <PauseCircle className={ic} />, tone: "amber", href: jcList(d.links.onHold) },
    r("quality") && { title: "QC inspections pending", sub: "Waiting for a pass / fail result", count: a.qcPending, icon: <ClipboardCheck className={ic} />, tone: "blue", href: "/quality" },
    r("quality") && { title: "QC failures (30 days)", sub: "Inspections that failed recently", count: a.qcFailed30, icon: <XCircle className={ic} />, tone: "red", href: "/quality" },
    { title: "Drawing assignments overdue", sub: a.asgReview ? `${a.asgReview} submitted, waiting for review` : "Open past their due date", count: a.asgOverdue, icon: <FileStack className={ic} />, tone: "orange", href: r("department") ? "/department" : "/my-work" },
    r("vendor-work-orders") && { title: "Vendor work orders out", sub: a.vwoLate ? `${a.vwoLate} past the expected return date` : "None overdue", count: a.vwoOut, icon: <Truck className={ic} />, tone: "pink", href: "/vendor-work-orders" },
    r("vendor-rejections") && { title: "Vendor rejections to resolve", sub: a.rejPending ? `${fmtQty(a.rejPendingQty)} qty awaiting rework / return / scrap` : "Nothing pending", count: a.rejPending, icon: <ShieldAlert className={ic} />, tone: "violet", href: "/vendor-rejections" },
    r("production") && { title: "Production batches running", sub: a.batchesPlanned ? `${a.batchesPlanned} more planned` : "No batches planned", count: a.batchesInProgress, icon: <Factory className={ic} />, tone: "teal", href: "/production" },
  ]);

  const quick = only<QuickLink>([
    canCreateJobcard(role) && { href: "/jobcards/new", label: "New jobcard", icon: <PlusCircle className={ic} /> },
    w("production") && { href: "/production/new", label: "New production batch", icon: <Factory className={ic} /> },
    w("quality") && { href: "/quality/new", label: "New QC inspection", icon: <ClipboardCheck className={ic} /> },
    w("issue-slips") && { href: "/issue-slips/new", label: "New issue slip", icon: <ClipboardList className={ic} /> },
    w("vendor-work-orders") && { href: "/vendor-work-orders/new", label: "New vendor work order", icon: <Truck className={ic} /> },
    r("jobcards") && { href: "/jobcards", label: "Jobcards", icon: <Hammer className={ic} /> },
    r("scheduling") && { href: "/scheduling", label: "Scheduling", icon: <CalendarClock className={ic} /> },
    r("department") && { href: "/department", label: "Department work", icon: <Users className={ic} /> },
    r("boms") && { href: "/boms", label: "Bills of material", icon: <Layers className={ic} /> },
    r("machines") && { href: "/machines", label: "Machines", icon: <Cog className={ic} /> },
    r("analytics-production") && { href: "/analytics/production", label: "Production analytics", icon: <BarChart3 className={ic} /> },
  ]);

  const producedDelta = kpi.producedMonth - kpi.producedPrev;

  return (
    <div>
      <DashHeader title="Manufacturing dashboard"
        subtitle={scoped ? "Jobcards, production and quality for the projects assigned to you" : "Jobcards, production, quality and shop-floor load"}
        actions={canCreateJobcard(role) ? <LinkButton href="/jobcards/new" label="+ New jobcard" /> : undefined} />

      <KpiGrid>
        <KpiCard label="Open jobcards" value={kpi.openJobcards} tone="blue" icon={<Hammer className={ic} />}
          sub={`${kpi.inProgress} in progress · ${kpi.onHold} on hold`} href={jcHref} />
        <KpiCard label="Overdue jobcards" value={kpi.overdue} tone={kpi.overdue ? "red" : "green"} icon={<CalendarClock className={ic} />}
          sub="Open past their end date" href={jcList(d.links.overdue)} />
        <KpiCard label="Produced this month" value={fmtQty(kpi.producedMonth)} tone="teal" icon={<Factory className={ic} />}
          sub={`${kpi.batchesMonth} batch${kpi.batchesMonth === 1 ? "" : "es"} completed · ${producedDelta >= 0 ? "+" : "−"}${fmtQty(Math.abs(producedDelta))} vs last month`}
          href={r("production") ? "/production" : undefined} />
        <KpiCard label="QC pass rate (90 days)" value={kpi.qcPassPct === null ? "—" : `${kpi.qcPassPct}%`}
          tone={kpi.qcPassPct === null ? "slate" : kpi.qcPassPct >= 95 ? "green" : kpi.qcPassPct >= 80 ? "amber" : "red"}
          icon={<ShieldCheck className={ic} />} sub={kpi.qcDecided ? `${kpi.qcDecided} inspections decided` : "No inspections decided yet"}
          href={r("quality") ? "/quality" : undefined} />
      </KpiGrid>

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className={pi} />} tone="orange">
          <AttentionList items={attention} />
        </Panel>
        <Panel title="Jobcards opened vs completed — last 12 months" icon={<BarChart3 className={pi} />} className="xl:col-span-2" bodyClassName="p-4">
          <TrendChart data={d.trend} title="Jobcards opened and completed per month"
            series={[{ label: "Opened", color: SERIES.primary }, { label: "Completed", color: SERIES.positive }]} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Jobcards by status" icon={<Hammer className={pi} />} viewAllHref={jcHref}>
          <BarList empty="No jobcards yet." rows={d.byStatus.map((s) => ({ label: s.label, value: s.count, count: s.count, color: s.color, href: jcList(s.href) }))} />
        </Panel>
        <Panel title="Work stage of open jobcards" icon={<Wrench className={pi} />} tone="violet">
          <BarList empty="No open jobcards." rows={d.byWork.map((s) => ({ label: s.label, value: s.count, count: s.count, color: s.color }))} />
        </Panel>
        <Panel title="Department load" icon={<Users className={pi} />} tone="teal" viewAllHref={r("department") ? "/department" : undefined}>
          <BarList empty="No open drawings or operation tasks."
            rows={d.departmentLoad.map((dl) => ({ label: dl.label, value: dl.total, count: dl.total, right: `${dl.drawings} drw · ${dl.tasks} ops` }))} />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Open drawing assignments (drw) + open operation tasks (ops)</p>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="QC results — last 90 days" icon={<ShieldCheck className={pi} />} tone="green" viewAllHref={r("quality") ? "/quality" : undefined} bodyClassName="p-4">
          <StackedBar title="QC results" empty="No inspections in the last 90 days."
            segments={[
              { label: "Passed", value: d.qc.pass, color: SERIES.positive },
              { label: "Failed", value: d.qc.fail, color: SERIES.negative },
              { label: "Pending", value: d.qc.pending, color: SERIES.muted },
            ]} />
          {d.qc.sources.length > 0 && (
            <div className="mt-4 border-t border-slate-100 pt-3">
              <BarList rows={d.qc.sources.map((s) => ({
                label: s.label, value: s.pass + s.fail + s.pending, count: s.pass + s.fail + s.pending,
                right: s.decided ? `${Math.round((s.pass / s.decided) * 100)}% pass` : "pending",
              }))} />
            </div>
          )}
        </Panel>
        <Panel title="Rejections & scrap" icon={<XCircle className={pi} />} tone="red" bodyClassName="p-4">
          <dl className="grid grid-cols-2 gap-3">
            {[
              { k: "Rejected this month", v: fmtQty(q.rejectedMonth), s: `of ${fmtQty(q.producedMonth + q.rejectedMonth)} produced` },
              { k: "Rejection rate (12 months)", v: q.rejectionPct === null ? "—" : `${q.rejectionPct}%`, s: `${fmtQty(q.rejected)} rejected · ${fmtQty(q.produced)} good` },
              { k: "Vendor rejections open", v: String(q.vendorPending), s: a.rejPending ? `${fmtQty(a.rejPendingQty)} qty to dispose` : "Nothing pending" },
              { k: "Scrapped (90 days)", v: fmtQty(q.scrapQty), s: `${q.scrapCount} scrap disposition${q.scrapCount === 1 ? "" : "s"}` },
            ].map((x) => (
              <div key={x.k} className="rounded-lg bg-slate-50 px-3 py-2.5 ring-1 ring-slate-100">
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{x.k}</dt>
                <dd className="mt-1 text-lg font-bold tabular-nums text-slate-800">{x.v}</dd>
                <dd className="text-[11px] text-slate-500">{x.s}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-[11px] text-slate-400">Quantities add up across items and units — use them as a trend signal.</p>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Overdue jobcards" icon={<CalendarClock className={pi} />} tone="red" viewAllHref={jcList(d.links.overdue)}>
          <MiniList empty="No overdue jobcards." items={d.overdueList.map((j) => {
            const due = dueLabel(j.endDate);
            return {
              key: j.id, href: jcDetail(j.id), icon: <Hammer className={ic} />,
              title: `${j.number} · ${j.itemDescription}`,
              sub: `${j.party?.name ?? "In-house"} · ${due.text}`, subTone: due.late ? "red" as const : "normal" as const,
              right: <MiniRight value={qtyProgress(j.qtyProduced, j.qtyOrdered)} sub={j.status.replace(/_/g, " ").toLowerCase()} />,
            };
          })} />
        </Panel>
        <Panel title="Due in the next 14 days" icon={<CalendarClock className={pi} />} tone="amber" viewAllHref={r("scheduling") ? "/scheduling" : jcList(d.links.dueSoon)}>
          <MiniList empty="Nothing due in the next two weeks." items={d.upcoming.map((j) => ({
            key: j.id, href: jcDetail(j.id), icon: <Hammer className={ic} />,
            title: `${j.number} · ${j.itemDescription}`,
            sub: `${j.party?.name ?? "In-house"} · ${dueLabel(j.endDate).text} (${fmtDate(j.endDate)})`,
            right: <MiniRight value={qtyProgress(j.qtyProduced, j.qtyOrdered)} sub={j.workStatus.replace(/_/g, " ").toLowerCase()} />,
          }))} />
        </Panel>
        <Panel title="Recently completed" icon={<CheckCircle2 className={pi} />} tone="green" viewAllHref={jcList("/jobcards?status=COMPLETED")}>
          <MiniList empty="No completed jobcards yet." items={d.completed.map((j) => ({
            key: j.id, href: jcDetail(j.id), icon: <CheckCircle2 className={ic} />,
            title: `${j.number} · ${j.itemDescription}`,
            sub: `${j.party?.name ?? "In-house"}${j.completedAt ? ` · completed ${fmtDate(j.completedAt)}` : ""}`,
            right: <MiniRight value={fmtQty(Number(j.qtyProduced))} sub={Number(j.qtyRejected) > 0 ? `${fmtQty(Number(j.qtyRejected))} rejected` : "no rejections"} tone="green" />,
          }))} />
        </Panel>
        {r("vendor-work-orders") && (
          <Panel title="Vendor work orders out" icon={<Truck className={pi} />} tone="pink" viewAllHref="/vendor-work-orders">
            <MiniList empty="No work is out with vendors." items={d.vwoList.map((v) => {
              const due = v.expectedReturnDate ? dueLabel(v.expectedReturnDate) : null;
              return {
                key: v.id, href: `/vendor-work-orders/${v.id}`, icon: <Truck className={ic} />,
                title: `${v.number} · ${v.party.name}`,
                sub: `${v.jobcard ? `${v.jobcard.number} · ` : ""}${v.expectedReturnDate ? `Expected back ${fmtDate(v.expectedReturnDate)}${due?.late ? ` · ${due.text}` : ""}` : "No return date"}`,
                subTone: due?.late ? "red" as const : "normal" as const,
                right: <MiniRight value={v.status.replace(/_/g, " ").toLowerCase()} />,
              };
            })} />
          </Panel>
        )}
      </div>

      <QuickLinks title="Quick actions" links={quick} />
    </div>
  );
}
