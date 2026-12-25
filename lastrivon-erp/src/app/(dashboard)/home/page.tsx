import Link from "next/link";
import { redirect } from "next/navigation";
import {
  ArrowDownLeft, ArrowUpRight, Banknote, Landmark, ReceiptText, ShoppingCart, ClipboardList, PackageCheck,
  Wrench, AlertTriangle, FileText, Truck, Boxes, Factory, Users, Package, ClipboardCheck, Hourglass, Wallet,
  CreditCard, NotebookPen, Activity, HardHat, Send, Building2, ShieldCheck, Calculator, CalendarClock, Hash,
  FileWarning, ListRestart, PackageSearch, Layers, Handshake, BarChart3, TrendingUp, ListChecks, UserCheck,
} from "lucide-react";
import type { SessionUser } from "@/lib/auth";
import { can, canCreateJobcard } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { posInt } from "@/lib/api";
import { Badge } from "@/components/ui";
import {
  AttentionList, DashHeader, KpiCard, KpiGrid, MiniList, Panel, QuickLinks, fmtInr0, fmtInrCompact, only,
  type AttentionItem, type MiniItem, type QuickLink,
} from "@/components/dash";
import { SERIES, TrendChart } from "@/components/charts";
import type { LedgerAccount } from "@/lib/dashboards/common";
import { loadFloorHome, loadOfficeHome } from "@/lib/dashboards/home";
import { approvalsHref } from "@/components/approvals/meta";
import { daysFromToday } from "@/lib/dashboards/period";

export const dynamic = "force-dynamic";

const ic = "h-4 w-4";

export default async function DashboardPage() {
  const user = await requirePageAccess("dashboard");
  if (user.role === "VENDOR") redirect("/vendor-portal");
  // Office roles (sales analytics access) get the ERP overview; floor roles their own work.
  if (can(user.role, "analytics-sales", "read")) return <OfficeHome user={user} />;
  return <FloorHome user={user} />;
}

/** Module dashboards the caller may open (discoverability: one click instead of hunting the menu). */
function dashboardLinks(role: string): QuickLink[] {
  return only<QuickLink>([
    can(role, "invoices", "read") && { href: "/sales", label: "Sales dashboard", icon: <ReceiptText className={ic} /> },
    can(role, "purchase-orders", "read") && { href: "/purchase", label: "Purchase dashboard", icon: <ShoppingCart className={ic} /> },
    can(role, "stock", "read") && { href: "/inventory", label: "Inventory dashboard", icon: <Boxes className={ic} /> },
    can(role, "analytics-production", "read") && { href: "/manufacturing", label: "Manufacturing dashboard", icon: <Factory className={ic} /> },
    can(role, "reports", "read") && { href: "/accounting", label: "Accounts dashboard", icon: <Landmark className={ic} /> },
    can(role, "crm", "read") && { href: "/crm", label: "CRM dashboard", icon: <Handshake className={ic} /> },
  ]);
}

function ledgerHref(rows: LedgerAccount[], canReports: boolean): string | undefined {
  if (!canReports) return undefined;
  // Only a real account id goes into the ledger link; anything else falls back to the trial balance.
  const accountId = rows.length === 1 ? posInt(rows[0].id) : null;
  return accountId ? `/reports/general-ledger?accountId=${accountId}` : "/reports/trial-balance";
}

function changeSub(now: number, prev: number, what: string): string {
  if (prev <= 0) return now > 0 ? `${what} · no sales last month` : what;
  const delta = Math.round(((now - prev) / prev) * 100);
  return `${what} · ${delta >= 0 ? "▲" : "▼"} ${Math.abs(delta)}% vs last month`;
}

async function OfficeHome({ user }: { user: SessionUser }) {
  const role = user.role;
  const d = await loadOfficeHome(user);
  const { money, kpi, attention: a, see } = d;
  const canReports = can(role, "reports", "read");

  const attention = only<AttentionItem>([
    see.invoices && { title: "Overdue invoices", sub: a.overdueInvoices ? `${fmtInrCompact(a.overdueValue)} past the due date` : "All invoices within terms", count: a.overdueInvoices, icon: <FileWarning className={ic} />, tone: "red", href: "/invoices" },
    see.bills && { title: "Vendor bills overdue", sub: a.billsOverdue ? `${fmtInrCompact(a.billsOverdueValue)} to pay` : "No bills past due", count: a.billsOverdue, icon: <CreditCard className={ic} />, tone: "orange", href: "/vendor-bills" },
    // The inbox has a purchase-order tab only for PO approvers (APPROVE_PO): they get the count that tab
    // lists (within their limit, not their own under maker-checker); everyone else the filtered list.
    see.po && (d.approvals.canApprovePos
      ? { title: "POs awaiting your approval", sub: "Purchase orders you can sign off now", count: d.approvals.poCount, icon: <ShoppingCart className={ic} />, tone: "amber", href: approvalsHref("PURCHASE_ORDER") }
      : { title: "POs pending approval", sub: "Purchase orders waiting for an approver's sign-off", count: a.poPending, icon: <ShoppingCart className={ic} />, tone: "amber", href: "/purchase-orders?status=PENDING_APPROVAL" }),
    // Each count opens the list it was taken from: the indent approver's review tab, GRNs still in QC,
    // open jobcards past their end date.
    see.req && { title: "Requisitions pending approval", sub: "Indents raised by departments", count: a.reqPending, icon: <ClipboardList className={ic} />, tone: "amber", href: "/requisitions?tab=pending" },
    see.grn && { title: "GRNs pending QC", sub: "Goods received, not yet accepted", count: a.grnPending, icon: <PackageCheck className={ic} />, tone: "blue", href: "/grn?status=PENDING" },
    see.hsn && { title: "HSN codes pending", sub: `${a.hsnPending} awaiting a code · ${a.hsnSubmitted} awaiting approval`, count: a.hsnPending + a.hsnSubmitted, icon: <Hash className={ic} />, tone: "violet", href: "/hsn-approvals" },
    see.jobcards && { title: "Overdue jobcards", sub: "Open jobcards past their end date", count: a.jcOverdue, icon: <Wrench className={ic} />, tone: "red", href: "/jobcards?due=OVERDUE" },
    see.backOrders && { title: "Open back orders", sub: "Short-shipped order lines to fulfil", count: a.backOrders, icon: <ListRestart className={ic} />, tone: "orange", href: "/back-orders" },
    see.dc && { title: "Returnable challans overdue", sub: "Material out past its expected return date", count: a.dcOverdue, icon: <Truck className={ic} />, tone: "pink", href: "/delivery-challans" },
  ]);

  const approvals: MiniItem[] = [
    ...d.approvals.pos.map((po): MiniItem => ({
      key: `po-${po.id}`, href: po.link, icon: <ShoppingCart className={ic} />,
      title: `${po.number}${po.party ? ` · ${po.party}` : ""}`, sub: `Purchase order · waiting since ${fmtDate(po.requestedAt)}`,
      right: <span className="shrink-0 text-xs font-semibold tabular-nums text-slate-800">{fmtInr0(po.amount ?? 0)}</span>,
    })),
    ...d.approvals.reqs.map((rq): MiniItem => ({
      key: `rq-${rq.id}`, href: `/requisitions/${rq.id}`, icon: <ClipboardList className={ic} />,
      title: `${rq.number} · ${rq.department?.name ?? rq.requestedBy?.name ?? "Requisition"}`,
      sub: `${rq._count.lines} item${rq._count.lines === 1 ? "" : "s"} · ${fmtDate(rq.date)}${rq.purpose ? ` · ${rq.purpose}` : ""}`,
      right: <Badge status={rq.priority} />,
    })),
    ...(d.approvals.qcPending ? [{
      key: "qc", href: approvalsHref("QUALITY_CHECK"), icon: <ShieldCheck className={ic} />,
      title: `${d.approvals.qcPending} quality check${d.approvals.qcPending === 1 ? "" : "s"} waiting on you`, sub: "Record the result or post the disposition in Approvals",
    } satisfies MiniItem] : []),
  ];

  // 13 create shortcuts, each shown only with write access to its module.
  const w = (area: string) => can(role, area, "write");
  const quickAllowed = only<QuickLink>([
    w("quotations") && { href: "/quotations/new", label: "New quotation", icon: <FileText className={ic} /> },
    w("sales-orders") && { href: "/sales-orders/new", label: "New sales order", icon: <ClipboardCheck className={ic} /> },
    w("invoices") && { href: "/invoices/new", label: "New invoice", icon: <ReceiptText className={ic} /> },
    w("payments") && { href: "/payments/new", label: "Record payment", icon: <Wallet className={ic} /> },
    w("purchase-orders") && { href: "/purchase-orders/new", label: "New purchase order", icon: <ShoppingCart className={ic} /> },
    w("grn") && { href: "/grn/new", label: "New goods receipt", icon: <PackageCheck className={ic} /> },
    canCreateJobcard(role) && { href: "/jobcards/new", label: "New jobcard", icon: <Wrench className={ic} /> },
    w("parties") && { href: "/parties/new", label: "New party", icon: <Users className={ic} /> },
    w("items") && { href: "/items/new", label: "New item", icon: <Package className={ic} /> },
    w("delivery-challans") && { href: "/delivery-challans/new", label: "New delivery challan", icon: <Truck className={ic} /> },
    w("requisitions") && { href: "/requisitions/new", label: "New requisition", icon: <ClipboardList className={ic} /> },
    w("expenses") && { href: "/expenses/new", label: "New expense", icon: <Banknote className={ic} /> },
    w("journals") && { href: "/journals/new", label: "New journal", icon: <NotebookPen className={ic} /> },
  ]);

  return (
    <div>
      <DashHeader title={d.companyName} subtitle="ERP control centre — money, orders, production and what needs attention today" />

      <KpiGrid>
        {see.invoices && (
          <KpiCard label="To receive" value={fmtInr0(money.toReceive)} tone="green" icon={<ArrowDownLeft className={ic} />}
            sub={`${money.receiveCount} open invoice${money.receiveCount === 1 ? "" : "s"} · ${fmtInrCompact(money.overdueValue)} overdue`}
            href={canReports ? "/reports/receivables-aging" : "/invoices"} />
        )}
        {see.bills && (
          <KpiCard label="To pay" value={fmtInr0(money.toPay)} tone="red" icon={<ArrowUpRight className={ic} />}
            sub={`${money.payCount} open vendor bill${money.payCount === 1 ? "" : "s"} · ${money.billsOverdue} overdue`} href="/vendor-bills" />
        )}
        {see.accounts && (
          <KpiCard label="Cash in hand" value={fmtInr0(money.cash)} tone="amber" icon={<Banknote className={ic} />}
            sub={money.cashAccounts.map((c) => c.name).join(", ") || "No cash account"} href={ledgerHref(money.cashAccounts, canReports)} />
        )}
        {see.accounts && (
          <KpiCard label="Bank balance" value={fmtInr0(money.bank)} tone="blue" icon={<Landmark className={ic} />}
            sub={money.bankAccounts.length === 1 ? money.bankAccounts[0].name : `${money.bankAccounts.length} bank accounts`} href={ledgerHref(money.bankAccounts, canReports)} />
        )}
      </KpiGrid>

      <KpiGrid cols={6} className="mt-4">
        {see.invoices && (
          <KpiCard label="Sales this month" value={fmtInrCompact(kpi.salesMonth)} tone="violet" icon={<TrendingUp className={ic} />}
            sub={changeSub(kpi.salesMonth, kpi.salesPrev, `${kpi.salesMonthCount} invoices`)} href="/sales" />
        )}
        {see.po && (
          <KpiCard label="Purchases this month" value={fmtInrCompact(kpi.poMonth)} tone="teal" icon={<ShoppingCart className={ic} />}
            sub={`${kpi.poMonthCount} purchase order${kpi.poMonthCount === 1 ? "" : "s"}`} href="/purchase" />
        )}
        {see.so && (
          <KpiCard label="Open sales orders" value={kpi.openSo} tone="blue" icon={<ClipboardCheck className={ic} />}
            sub={`${fmtInrCompact(kpi.openSoValue)} confirmed / processing`} href="/sales-orders" />
        )}
        {see.po && (
          <KpiCard label="Open purchase orders" value={kpi.openPo} tone="orange" icon={<PackageSearch className={ic} />}
            sub={`${fmtInrCompact(kpi.openPoValue)} awaiting receipt`} href="/purchase-orders" />
        )}
        {see.jobcards && (
          <KpiCard label="Jobcards in progress" value={kpi.jcInProgress} tone="pink" icon={<Wrench className={ic} />}
            sub={`${kpi.jcOnHold} on hold`} href="/jobcards?status=IN_PROGRESS" />
        )}
        {see.items && (
          <KpiCard label="Low-stock items" value={kpi.lowStock} tone={kpi.lowStock ? "red" : "green"} icon={<Boxes className={ic} />}
            sub="At or below minimum level" href={can(role, "purchase-orders", "read") ? "/purchase-suggestions" : "/inventory"} />
        )}
      </KpiGrid>

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className="h-3.5 w-3.5" />} tone="orange" viewAllHref="/action-center">
          {attention.length ? <AttentionList items={attention} /> : <p className="px-3 py-6 text-sm text-slate-400">Nothing to review for your role.</p>}
        </Panel>
        <Panel title="Net sales vs collections — last 12 months" icon={<BarChart3 className="h-3.5 w-3.5" />} className="xl:col-span-2"
          viewAllHref={see.invoices ? "/sales" : undefined} bodyClassName="p-4">
          {see.invoices
            ? <TrendChart data={d.trend} series={[{ label: "Net sales", color: SERIES.primary }, { label: "Collections", color: SERIES.compare }]}
                valueFmt={fmtInrCompact} title="Net sales and collections per month, last 12 months" />
            : <p className="py-10 text-center text-sm text-slate-400">Sales figures are not available for your role.</p>}
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {see.so && (
          <Panel title="Recent sales orders" icon={<ClipboardCheck className="h-3.5 w-3.5" />} viewAllHref="/sales-orders">
            <MiniList empty="No sales orders yet." items={d.recentSo.map((so) => ({
              key: so.id, href: `/sales-orders/${so.id}`, icon: <ClipboardCheck className={ic} />,
              title: `${so.number} · ${so.party.name}`, sub: fmtDate(so.date),
              right: (
                <span className="flex shrink-0 flex-col items-end gap-1">
                  <span className="text-xs font-semibold tabular-nums text-slate-800">{fmtInr0(Number(so.total))}</span>
                  <Badge status={so.status} />
                </span>
              ),
            }))} />
          </Panel>
        )}
        {see.approvals && (
          <Panel title="Pending approvals" icon={<UserCheck className="h-3.5 w-3.5" />} tone="amber" viewAllHref="/approvals">
            <MiniList empty="Nothing waiting for approval." items={approvals} />
          </Panel>
        )}
        <Panel title={role === "ADMIN" || role === "MANAGER" ? "Recent activity" : "My recent activity"} icon={<Activity className="h-3.5 w-3.5" />} tone="green">
          <MiniList empty="No activity recorded yet." items={d.audit.map((x) => ({
            key: x.id, title: `${x.action} · ${x.entity}${x.entityId ? ` #${x.entityId}` : ""}`,
            sub: `${x.userEmail} · ${fmtDateTime(x.createdAt)}`,
          }))} />
        </Panel>
      </div>

      <QuickLinks title="Quick actions" links={quickAllowed} />
      <QuickLinks title="Module dashboards" links={dashboardLinks(role)} />
    </div>
  );
}

async function FloorHome({ user }: { user: SessionUser }) {
  const role = user.role;
  const d = await loadFloorHome(user);
  const reviewHref = role === "DEPARTMENT_HEAD" ? "/department" : can(role, "my-projects", "read") ? "/my-projects" : "/my-work";

  const attention: AttentionItem[] = [
    { title: "Overdue jobcards", sub: "Open jobcards past their end date", count: d.kpi.overdue, icon: <Wrench className={ic} />, tone: "red", href: "/jobcards" },
    { title: "Drawings due within 7 days", sub: "Includes anything already past due", count: d.kpi.assignmentsDue, icon: <CalendarClock className={ic} />, tone: "orange", href: "/my-work" },
    { title: "Waiting for my review", sub: "Work submitted back to you", count: d.kpi.toReview, icon: <ListChecks className={ic} />, tone: "violet", href: reviewHref },
  ];

  const links = only<QuickLink>([
    can(role, "my-work", "read") && { href: "/my-work", label: "My work", icon: <HardHat className={ic} /> },
    can(role, "my-projects", "read") && { href: "/my-projects", label: "My projects", icon: <Send className={ic} /> },
    can(role, "department", "read") && { href: "/department", label: "My department", icon: <Building2 className={ic} /> },
    can(role, "jobcards", "read") && { href: "/jobcards", label: "Jobcards", icon: <Wrench className={ic} /> },
    canCreateJobcard(role) && { href: "/jobcards/new", label: "New jobcard", icon: <Wrench className={ic} /> },
    can(role, "quality", "read") && { href: "/quality", label: "Quality checks", icon: <ShieldCheck className={ic} /> },
    can(role, "production", "read") && { href: "/production", label: "Production", icon: <Factory className={ic} /> },
    can(role, "boms", "read") && { href: "/boms", label: "Bill of materials", icon: <Layers className={ic} /> },
    can(role, "scheduling", "read") && { href: "/scheduling", label: "Scheduling", icon: <CalendarClock className={ic} /> },
    can(role, "tools", "read") && { href: "/tools/metal-calculator", label: "Metal calculator", icon: <Calculator className={ic} /> },
  ]);

  return (
    <div>
      <DashHeader title={d.companyName} subtitle="My workspace — drawings, jobcards and tasks assigned to me" />

      <KpiGrid>
        <KpiCard label="My open jobcards" value={d.kpi.openCards} tone="blue" icon={<Wrench className={ic} />}
          sub={`${d.kpi.inProgress} in progress`} href="/jobcards" />
        <KpiCard label="Drawings waiting on me" value={d.kpi.drawings} tone="orange" icon={<HardHat className={ic} />}
          sub={`${d.kpi.assignmentsDue} due within 7 days`} href="/my-work" />
        <KpiCard label="My operation tasks" value={d.kpi.myTasks} tone="violet" icon={<ListChecks className={ic} />}
          sub="Not started, in progress or reopened" href="/my-work" />
        <KpiCard label="Waiting for my review" value={d.kpi.toReview} tone={d.kpi.toReview ? "amber" : "green"} icon={<Hourglass className={ic} />}
          sub="Submitted back to you" href={reviewHref} />
      </KpiGrid>

      <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className="h-3.5 w-3.5" />} tone="orange" viewAllHref="/action-center">
          <AttentionList items={attention} />
        </Panel>
        <Panel title="Drawings assigned to me" icon={<HardHat className="h-3.5 w-3.5" />} viewAllHref="/my-work">
          <MiniList empty="No open drawing assignments." items={d.myAssignments.map((x) => {
            const pages = pageLabel(x.pageNumbers);
            const late = x.dueDate ? daysFromToday(x.dueDate) < 0 : false;
            return {
              key: x.id, href: `/jobcards/${x.attachment.refId}`, icon: <FileText className={ic} />,
              title: `${x.jobcardNumber ?? "Jobcard"} · ${x.attachment.filename}`,
              sub: `${pages} · from ${x.assignedBy.name}${x.dueDate ? ` · due ${fmtDate(x.dueDate)}` : ""}`,
              subTone: late ? "red" : "normal",
              right: <Badge status={x.status} />,
            } satisfies MiniItem;
          })} />
        </Panel>
        <Panel title="Jobcards in progress" icon={<Wrench className="h-3.5 w-3.5" />} tone="pink" viewAllHref="/jobcards">
          <MiniList empty="No jobcards in progress." items={d.jobcards.map((j) => ({
            key: j.id, href: `/jobcards/${j.id}`, icon: <Wrench className={ic} />,
            title: `${j.number} · ${j.itemDescription}`,
            sub: `${Number(j.qtyOrdered)} pcs${j.endDate ? ` · due ${fmtDate(j.endDate)}` : ""}`,
            right: <Badge status={j.workStatus === "NOT_STARTED" ? j.status : j.workStatus} />,
          }))} />
        </Panel>
      </div>

      <QuickLinks title="Quick links" links={links} />

      <section className="mt-5 rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label="My recent activity">
        <h2 className="flex items-center gap-2 border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          <Activity className="h-4 w-4 text-emerald-500" aria-hidden="true" /> My recent activity
        </h2>
        <MiniList empty="No activity recorded yet." items={d.audit.map((x) => ({
          key: x.id, title: `${x.action} · ${x.entity}${x.entityId ? ` #${x.entityId}` : ""}`, sub: fmtDateTime(x.createdAt),
        }))} />
      </section>

      {can(role, "my-work", "read") && (
        <Link href="/my-work" className="mt-5 inline-flex items-center gap-1 text-sm font-medium text-indigo-600 hover:text-indigo-800">
          Go to my work →
        </Link>
      )}
    </div>
  );
}

/** "Pages 3–5" / "Page 2" / "All pages" from the stored JSON page list. */
function pageLabel(raw: string | null): string {
  if (!raw) return "All pages";
  try {
    const pages = (JSON.parse(raw) as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    if (!pages.length) return "All pages";
    if (pages.length === 1) return `Page ${pages[0]}`;
    const contiguous = pages.every((p, i) => i === 0 || p === pages[i - 1] + 1);
    return contiguous ? `Pages ${pages[0]}–${pages[pages.length - 1]}` : `Pages ${pages.join(", ")}`;
  } catch {
    return "Selected pages";
  }
}
