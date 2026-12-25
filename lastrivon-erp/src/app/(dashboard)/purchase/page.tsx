import Link from "next/link";
import {
  AlertTriangle, BarChart3, CalendarClock, ClipboardList, CreditCard, FileMinus, Gauge, Inbox, Layers, Lightbulb, Network, PackageCheck,
  PackageSearch, RotateCcw, ShoppingCart, Timer, Truck, UserCheck, Users,
} from "lucide-react";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate, fmtMoney } from "@/lib/format";
import { Badge, LinkButton } from "@/components/ui";
import { DocActions } from "@/components/DocActions";
import { PoRejectButton } from "../purchase-orders/[id]/PoRejectButton";
import {
  AttentionList, BarList, DashHeader, KpiCard, KpiGrid, MiniList, MiniRight, Panel, QuickLinks, fmtInr0, fmtInrCompact, only,
  type AttentionItem, type QuickLink,
} from "@/components/dash";
import { SERIES, TrendChart } from "@/components/charts";
import { loadPurchaseActions, loadPurchaseDashboard } from "@/lib/dashboards/purchase";
import { approvalsHref } from "@/components/approvals/meta";
import { daysFromToday } from "@/lib/dashboards/period";

export const dynamic = "force-dynamic";

const ic = "h-4 w-4";
const pi = "h-3.5 w-3.5";

/** Mapsoft-style purchase dashboard: indents → POs → receipts → vendor bills. */
export default async function PurchaseDashboardPage() {
  const user = await requirePageAccess("purchase-orders");
  const role = user.role;
  const r = (m: string) => can(role, m, "read");
  const w = (m: string) => can(role, m, "write");
  const [d, act] = await Promise.all([loadPurchaseDashboard(), loadPurchaseActions(user)]);
  const { kpi, attention: a } = d;
  const partyHref = (id: string | number) => (r("parties") ? `/parties/${id}` : undefined);
  // Requisition list views (requisitions/page.tsx): "Pending my approval" (?tab=pending) for indent
  // approvers (APPROVE_INDENT) and "Approved — to order" (?tab=approved) for roles that raise POs;
  // everyone else gets the same rows through the list's Status filter.
  const reqApprovedHref = w("purchase-orders") ? "/requisitions?tab=approved" : "/requisitions?status=APPROVED";
  // The approvals inbox lists POs only for PO approvers (APPROVE_PO); since round 3 Staff without the
  // right read the approvals module too, so they get the filtered PO list instead.
  const pendingPoHref = r("approvals") && act.poApprover ? approvalsHref("PURCHASE_ORDER") : "/purchase-orders?status=PENDING_APPROVAL";
  const rc = act.receipts;

  const attention = only<AttentionItem>([
    act.poApprover
      ? {
        title: "POs awaiting your approval",
        sub: act.posOverMyLimit
          ? `${fmtInrCompact(act.posAwaitingMeValue)} · ${act.posOverMyLimit} more above your limit`
          : act.posAwaitingMeCount ? `${fmtInrCompact(act.posAwaitingMeValue)} to approve` : "Nothing waiting for you",
        count: act.posAwaitingMeCount, icon: <UserCheck className={ic} />, tone: "amber", href: pendingPoHref,
      }
      : { title: "POs pending approval", sub: "Waiting for an approver's sign-off", count: a.poPending, icon: <UserCheck className={ic} />, tone: "amber", href: pendingPoHref },
    { title: "POs overdue for delivery", sub: "Open orders past their expected date", count: a.poLate, icon: <Timer className={ic} />, tone: "red", href: "/purchase/pending-receipts?overdue=1" },
    {
      title: "PO lines still to receive",
      sub: rc.lines ? `${rc.pos} PO${rc.pos === 1 ? "" : "s"} · ${fmtInrCompact(rc.pendingValue)} to arrive${rc.overdueLines ? ` · ${rc.overdueLines} overdue` : ""}` : "Every approved PO is received",
      count: rc.lines, icon: <Inbox className={ic} />, tone: "blue", href: "/purchase/pending-receipts",
    },
    // Indent approvers (APPROVE_INDENT) get their review queue; everyone else only the pending indents
    // they can see on the list (their own / their department's), never the company-wide count.
    act.reqAwaiting !== null
      ? { title: "Requisitions awaiting your review", sub: "Indents raised by departments", count: act.reqAwaiting, icon: <ClipboardList className={ic} />, tone: "orange", href: "/requisitions?tab=pending" }
      : act.reqPendingVisible !== null && { title: "Requisitions pending approval", sub: "Waiting for an indent approver", count: act.reqPendingVisible, icon: <ClipboardList className={ic} />, tone: "orange", href: "/requisitions?status=PENDING_APPROVAL" },
    act.reqApproved !== null && { title: "Approved requisitions to order", sub: "Convert these indents into purchase orders (fully or in parts)", count: act.reqApproved, icon: <ShoppingCart className={ic} />, tone: "violet", href: reqApprovedHref },
    r("grn") && { title: "GRNs pending QC", sub: "Received goods waiting for acceptance", count: a.grnPending, icon: <PackageCheck className={ic} />, tone: "blue", href: "/grn?status=PENDING" },
    r("vendor-bills") && { title: "Bills due in 7 days", sub: a.billsDueSoon ? `${fmtInrCompact(a.billsDueSoonValue)} falling due` : "Nothing falling due this week", count: a.billsDueSoon, icon: <CreditCard className={ic} />, tone: "amber", href: "/vendor-bills" },
    r("vendor-bills") && { title: "Bills overdue", sub: "Vendor bills past their due date", count: a.billsOverdue, icon: <AlertTriangle className={ic} />, tone: "red", href: "/vendor-bills" },
  ]);

  const quick = only<QuickLink>([
    w("purchase-orders") && { href: "/purchase-orders/new", label: "New purchase order", icon: <ShoppingCart className={ic} /> },
    { href: "/purchase/pending-receipts", label: "Pending receipts", icon: <Inbox className={ic} /> },
    w("requisitions") && { href: "/requisitions/new", label: "New requisition", icon: <ClipboardList className={ic} /> },
    w("grn") && { href: "/grn/new", label: "New goods receipt", icon: <PackageCheck className={ic} /> },
    w("vendor-bills") && { href: "/vendor-bills/new", label: "New vendor bill", icon: <FileMinus className={ic} /> },
    { href: "/purchase-suggestions", label: "Purchase suggestions", icon: <Lightbulb className={ic} /> },
    r("purchase-returns") && { href: "/purchase-returns", label: "Purchase returns", icon: <RotateCcw className={ic} /> },
    r("vendor-work-orders") && { href: "/vendor-work-orders", label: "Vendor work orders", icon: <Truck className={ic} /> },
    r("parties") && { href: "/parties", label: "Suppliers", icon: <Users className={ic} /> },
    r("approvals") && { href: "/approvals", label: "Approvals", icon: <UserCheck className={ic} /> },
    r("analytics-inventory") && { href: "/analytics/inventory", label: "Inventory analytics", icon: <BarChart3 className={ic} /> },
  ]);

  return (
    <div>
      <DashHeader title="Purchase dashboard" subtitle="Indents, purchase orders, goods receipts and vendor bills at a glance"
        actions={w("purchase-orders") ? <LinkButton href="/purchase-orders/new" label="+ New PO" /> : undefined} />

      <KpiGrid>
        <KpiCard label="POs this month" value={fmtInrCompact(kpi.poMonthValue)} tone="blue" icon={<ShoppingCart className={ic} />}
          sub={`${kpi.poMonthCount} purchase order${kpi.poMonthCount === 1 ? "" : "s"} raised`} href="/purchase-orders" />
        <KpiCard label="Open POs" value={kpi.openPoCount} tone="orange" icon={<PackageSearch className={ic} />}
          sub={`${fmtInrCompact(kpi.openPoPending)} still to receive`} href="/purchase/pending-receipts" />
        <KpiCard label="GRNs this month" value={kpi.grnMonthCount} tone="green" icon={<PackageCheck className={ic} />}
          sub={`${fmtInrCompact(kpi.grnMonthValue)} accepted`} href={r("grn") ? "/grn" : undefined} />
        <KpiCard label="Bills payable" value={fmtInrCompact(kpi.billsDue)} tone="pink" icon={<CreditCard className={ic} />}
          sub={`${kpi.billsCount} open bill${kpi.billsCount === 1 ? "" : "s"} · ${fmtInrCompact(kpi.billsOverdueValue)} overdue`}
          href={r("vendor-bills") ? "/vendor-bills" : undefined} />
      </KpiGrid>

      {(act.posAwaitingMe.length > 0 || act.mrpRun) && (
        <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
          {act.posAwaitingMe.length > 0 && (
            <Panel title="Awaiting your approval" icon={<UserCheck className={pi} />} tone="amber" viewAllHref={pendingPoHref}
              className={act.mrpRun ? "xl:col-span-2" : "xl:col-span-3"}>
              <ul className="divide-y divide-slate-100">
                {act.posAwaitingMe.map((po) => (
                  <li key={po.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
                    <Link href={`/purchase-orders/${po.id}`} className="font-medium text-indigo-700 hover:underline">{po.number}</Link>
                    <span className="text-slate-600">{po.party.name}</span>
                    <span className="text-xs text-slate-400">{fmtDate(po.date)}{po.createdByName ? ` · by ${po.createdByName}` : ""}</span>
                    <span className="ml-auto font-semibold tabular-nums text-slate-800">{fmtMoney(po.total)}</span>
                    <DocActions actions={[
                      { label: "Approve", endpoint: `/api/purchase-orders/${po.id}/approve`, variant: "success", confirm: `Approve ${po.number} for ${fmtMoney(po.total)}?` },
                    ]} />
                    {/* Same dialog as the order page: the reason (3+ characters, REJECT_REASON_REQUIRED) is checked before the server's 422. */}
                    <PoRejectButton poId={po.id} number={po.number} />
                  </li>
                ))}
              </ul>
              {act.poLimit !== null && (
                <p className="px-4 pb-2 text-[11px] text-slate-400">Your approval limit: {fmtMoney(act.poLimit)} per purchase order</p>
              )}
            </Panel>
          )}
          {act.mrpRun && (
            <Panel title="Latest MRP plan" icon={<Network className={pi} />} tone="violet" viewAllHref={`/mrp/${act.mrpRun.id}`}
              className={act.posAwaitingMe.length > 0 ? "" : "xl:col-span-3"}>
              <Link href={`/mrp/${act.mrpRun.id}`} className="block px-4 py-3 hover:bg-slate-50">
                <p className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                  <CalendarClock className={pi} /> {act.mrpRun.number} · {fmtDate(act.mrpRun.runDate)}
                </p>
                <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                  <dt className="text-slate-500">Purchase lines</dt><dd className="text-right tabular-nums">{act.mrpRun.purchaseCount}</dd>
                  <dt className="text-slate-500">Make lines</dt><dd className="text-right tabular-nums">{act.mrpRun.makeCount}</dd>
                  <dt className="text-slate-500">Late lines</dt>
                  <dd className={`text-right tabular-nums ${act.mrpRun.lateCount ? "font-semibold text-rose-700" : ""}`}>{act.mrpRun.lateCount}</dd>
                  <dt className="text-slate-500">Estimated purchase value</dt><dd className="text-right tabular-nums">{fmtInrCompact(act.mrpRun.purchaseValue)}</dd>
                </dl>
              </Link>
            </Panel>
          )}
        </div>
      )}

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className={pi} />} tone="orange">
          <AttentionList items={attention} />
        </Panel>
        <Panel title="Ordered vs received — last 12 months" icon={<BarChart3 className={pi} />} className="xl:col-span-2" bodyClassName="p-4">
          <TrendChart data={d.trend} valueFmt={fmtInrCompact} title="Purchase order value and accepted goods receipt value per month"
            series={[{ label: "PO value (incl. GST)", color: SERIES.primary }, { label: "Received (accepted, incl. GST)", color: SERIES.positive }]} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Purchases by vendor — 12 months" icon={<Users className={pi} />} viewAllHref={r("parties") ? "/parties" : undefined}>
          <BarList empty="No purchase orders in the last 12 months."
            rows={d.vendors.map((v) => ({ label: v.label, value: v.value, right: fmtInrCompact(v.value), count: v.count, href: partyHref(v.key) }))} />
        </Panel>
        <Panel title="Purchases by item category" icon={<Layers className={pi} />} tone="violet">
          <BarList empty="No purchase lines in the last 12 months."
            rows={d.categories.map((c) => ({ label: c.label, value: c.value, right: fmtInrCompact(c.value), count: c.count }))} />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Line value before GST · count = PO lines</p>
        </Panel>
        <Panel title="Purchase orders by status" icon={<ClipboardList className={pi} />} tone="teal" viewAllHref="/purchase-orders">
          <BarList rows={d.statuses.map((s) => ({ label: s.label, value: s.count, count: s.count, right: fmtInrCompact(s.value), color: s.color }))} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Recent purchase orders" icon={<ShoppingCart className={pi} />} viewAllHref="/purchase-orders">
          <MiniList empty="No purchase orders yet." items={d.recentPos.map((po) => ({
            key: po.id, href: `/purchase-orders/${po.id}`, icon: <ShoppingCart className={ic} />,
            title: `${po.number} · ${po.party.name}`,
            sub: `${fmtDate(po.date)}${po.expectedDate ? ` · expected ${fmtDate(po.expectedDate)}` : ""}`,
            right: <MiniRight value={fmtInr0(Number(po.total))} sub={<Badge status={po.status} />} />,
          }))} />
        </Panel>
        <Panel title="Late deliveries" icon={<Timer className={pi} />} tone="red" viewAllHref="/purchase-orders">
          <MiniList empty="Every open PO is within its expected date." items={d.latePos.map((po) => ({
            key: po.id, href: `/purchase-orders/${po.id}`, icon: <Timer className={ic} />,
            title: `${po.number} · ${po.party.name}`,
            sub: po.expectedDate ? `${Math.abs(daysFromToday(po.expectedDate))} days late · expected ${fmtDate(po.expectedDate)}` : "",
            subTone: "red",
            right: <MiniRight value={fmtInrCompact(po.pending)} sub="to receive" />,
          }))} />
        </Panel>
        <Panel title="Vendor on-time delivery" icon={<Gauge className={pi} />} tone="green">
          <BarList empty="No received POs with a promised date yet."
            rows={d.onTime.map((v) => ({
              label: v.name, value: v.pct, right: `${v.onTime}/${v.total} on time`, count: `${v.pct}%`,
              color: v.pct >= 80 ? "bg-emerald-600" : v.pct >= 60 ? "bg-amber-400" : "bg-rose-500", href: partyHref(v.id),
            }))} />
          <p className="px-3 pb-2 text-[11px] text-slate-400">
            First receipt on or before the PO&apos;s expected date · last 12 months
            {kpi.onTimePct !== null ? ` · overall ${kpi.onTimePct}% of ${kpi.onTimeBase} POs` : ""}
          </p>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Top items purchased — 12 months" icon={<PackageSearch className={pi} />} tone="blue">
          <BarList empty="No purchase lines in the last 12 months."
            rows={d.topItems.map((t) => ({ label: t.label, value: t.value, right: fmtInrCompact(t.value), count: t.count, href: r("items") ? `/items/${t.key}` : undefined }))} />
        </Panel>
        {r("vendor-bills") && (
          <Panel title="Bills due or overdue" icon={<CreditCard className={pi} />} tone="pink" viewAllHref="/vendor-bills">
            <MiniList empty="No vendor bills due in the next 7 days." items={d.dueBills.map((b) => ({
              key: b.id, href: `/vendor-bills/${b.id}`, icon: <FileMinus className={ic} />,
              title: `${b.number} · ${b.party.name}`,
              sub: b.dueDate ? `${b.overdue ? `${Math.abs(daysFromToday(b.dueDate))} days overdue` : "due"} · ${fmtDate(b.dueDate)}` : "No due date",
              subTone: b.overdue ? "red" : "normal",
              right: <MiniRight value={fmtInr0(b.outstanding)} tone={b.overdue ? "red" : "normal"} />,
            }))} />
          </Panel>
        )}
      </div>

      <QuickLinks title="Quick actions" links={quick} />
    </div>
  );
}
