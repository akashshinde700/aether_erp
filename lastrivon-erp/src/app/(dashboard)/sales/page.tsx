import {
  AlertTriangle, BarChart3, CalendarClock, ClipboardCheck, ClipboardList, FileText, FileWarning, Hourglass,
  ListRestart, Package, Percent, ReceiptText, Scale, TrendingUp, Truck, Undo2, Users, Wallet,
} from "lucide-react";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate } from "@/lib/format";
import { Badge, LinkButton } from "@/components/ui";
import {
  AttentionList, BarList, DashHeader, KpiCard, KpiGrid, MiniList, MiniRight, Panel, QuickLinks, fmtInr0, fmtInrCompact, only,
  type AttentionItem, type QuickLink,
} from "@/components/dash";
import { SERIES, StackedBar, TrendChart } from "@/components/charts";
import { loadSalesDashboard } from "@/lib/dashboards/sales";
import { invoiceOutstanding } from "@/lib/invoice";

export const dynamic = "force-dynamic";

const ic = "h-4 w-4";
const pi = "h-3.5 w-3.5";

function vsLastMonth(now: number, prev: number): string {
  if (prev <= 0) return now > 0 ? "first sales after a quiet month" : "no sales yet this month";
  const delta = Math.round(((now - prev) / prev) * 100);
  return `${delta >= 0 ? "▲" : "▼"} ${Math.abs(delta)}% vs last month`;
}

/** Mapsoft-style sales dashboard: quotations → orders → dispatch → invoices → collections. */
export default async function SalesDashboardPage() {
  const user = await requirePageAccess("invoices");
  const role = user.role;
  const r = (m: string) => can(role, m, "read");
  const w = (m: string) => can(role, m, "write");
  const d = await loadSalesDashboard();
  const { kpi, attention: a } = d;
  const partyHref = (id: string | number) => (r("parties") ? `/parties/${id}` : undefined);

  const attention = only<AttentionItem>([
    { title: "Overdue invoices", sub: a.overdue ? `${fmtInrCompact(a.overdueValue)} past the due date` : "All invoices within terms", count: a.overdue, icon: <FileWarning className={ic} />, tone: "red", href: "/invoices" },
    { title: "Invoices due in 7 days", sub: a.dueSoon ? `${fmtInrCompact(a.dueSoonValue)} to collect this week` : "Nothing falling due this week", count: a.dueSoon, icon: <CalendarClock className={ic} />, tone: "amber", href: "/invoices" },
    r("quotations") && { title: "Quotations expiring in 7 days", sub: `${a.quotesExpired} already past validity`, count: a.quotesExpiring, icon: <Hourglass className={ic} />, tone: "orange", href: "/quotations" },
    r("sales-orders") && { title: "Draft sales orders", sub: "Confirm or cancel these orders", count: a.draftSos, icon: <ClipboardList className={ic} />, tone: "violet", href: "/sales-orders" },
    r("sales-orders") && { title: "Orders waiting for dispatch", sub: "Confirmed quantity not yet dispatched", count: a.toDispatch, icon: <Truck className={ic} />, tone: "blue", href: "/sales-orders" },
    r("dispatch") && { title: "Draft dispatch challans", sub: "Prepared but not dispatched", count: a.draftDispatches, icon: <Truck className={ic} />, tone: "teal", href: "/dispatch" },
    r("back-orders") && { title: "Open back orders", sub: "Short-shipped lines to fulfil", count: a.backOrders, icon: <ListRestart className={ic} />, tone: "orange", href: "/back-orders" },
    r("delivery-challans") && { title: "Delivery challans out", sub: `${a.dcReturnableOut} returnable still with the party`, count: a.dcOut, icon: <Package className={ic} />, tone: "pink", href: "/delivery-challans" },
  ]);

  const quick = only<QuickLink>([
    w("quotations") && { href: "/quotations/new", label: "New quotation", icon: <FileText className={ic} /> },
    w("sales-orders") && { href: "/sales-orders/new", label: "New sales order", icon: <ClipboardCheck className={ic} /> },
    w("invoices") && { href: "/invoices/new", label: "New invoice", icon: <ReceiptText className={ic} /> },
    w("dispatch") && { href: "/dispatch/new", label: "New dispatch", icon: <Truck className={ic} /> },
    w("payments") && { href: "/payments/new", label: "Record receipt", icon: <Wallet className={ic} /> },
    r("sales-returns") && { href: "/sales-returns", label: "Sales returns", icon: <Undo2 className={ic} /> },
    r("reports") && { href: "/reports/receivables-aging", label: "Receivables aging", icon: <Scale className={ic} /> },
    r("analytics-sales") && { href: "/analytics/sales", label: "Sales analytics", icon: <BarChart3 className={ic} /> },
    r("reports") && { href: "/gst-returns", label: "GST returns", icon: <Percent className={ic} /> },
    r("crm") && { href: "/crm", label: "CRM dashboard", icon: <Users className={ic} /> },
  ]);

  return (
    <div>
      <DashHeader title="Sales dashboard" subtitle="Quotations, orders, dispatch, invoicing and collections"
        actions={w("invoices") ? <LinkButton href="/invoices/new" label="+ New invoice" /> : undefined} />

      <KpiGrid>
        <KpiCard label="Sales this month" value={fmtInrCompact(kpi.salesMonth)} tone="violet" icon={<TrendingUp className={ic} />}
          sub={`${kpi.salesMonthCount} invoices · ${vsLastMonth(kpi.salesMonth, kpi.salesPrev)}`} href="/invoices" />
        <KpiCard label="Quote conversion" value={kpi.conversionPct === null ? "—" : `${kpi.conversionPct}%`} tone="blue" icon={<Percent className={ic} />}
          sub={`${kpi.converted} of ${kpi.decided} sent quotes converted · ${kpi.openQuotes} open (${fmtInrCompact(kpi.openQuotesValue)})`}
          href={r("quotations") ? "/quotations" : undefined} />
        <KpiCard label="Order backlog" value={fmtInrCompact(kpi.backlogValue)} tone="orange" icon={<ClipboardCheck className={ic} />}
          sub={`${kpi.backlogOrders} of ${kpi.openSoCount} open orders still to dispatch`} href={r("sales-orders") ? "/sales-orders" : undefined} />
        <KpiCard label="Receivables" value={fmtInrCompact(kpi.receivables)} tone="green" icon={<Wallet className={ic} />}
          sub={`${kpi.receivableCount} open invoices · ${fmtInrCompact(kpi.overdueValue)} overdue`}
          href={r("reports") ? "/reports/receivables-aging" : "/invoices"} />
      </KpiGrid>

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className={pi} />} tone="orange">
          <AttentionList items={attention} />
        </Panel>
        <Panel title="Net sales vs collections — last 12 months" icon={<BarChart3 className={pi} />} className="xl:col-span-2" bodyClassName="p-4">
          <TrendChart data={d.trend} valueFmt={fmtInrCompact} title="Net sales and collections per month, last 12 months"
            series={[{ label: "Net sales (incl. GST, less returns)", color: SERIES.primary }, { label: "Collections (excl. advances and TDS)", color: SERIES.compare }]} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Receivables aging" icon={<Scale className={pi} />} tone="green"
          viewAllHref={r("reports") ? "/reports/receivables-aging" : undefined} bodyClassName="p-4">
          <StackedBar segments={d.aging} valueFmt={fmtInrCompact} title="Receivables by age" empty="Nothing outstanding — every invoice is settled." />
          {d.agingParties.length > 0 && (
            <div className="mt-4 border-t border-slate-100 pt-3">
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Largest balances</div>
              <ul className="space-y-1">
                {d.agingParties.map((p) => (
                  <li key={p.party} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate text-slate-600">{p.party}</span>
                    <span className="shrink-0 tabular-nums font-semibold text-slate-800">{fmtInr0(p.total)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Panel>
        <Panel title="Top customers — 12 months" icon={<Users className={pi} />} viewAllHref={r("parties") ? "/parties" : undefined}>
          <BarList empty="No invoices in the last 12 months."
            rows={d.topCustomers.map((c) => ({ label: c.label, value: c.value, right: fmtInrCompact(c.value), count: c.count, href: partyHref(c.key) }))} />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Invoice value incl. GST · count = invoices</p>
        </Panel>
        <Panel title="Top items sold — 12 months" icon={<Package className={pi} />} tone="violet">
          <BarList empty="No invoice lines in the last 12 months."
            rows={d.topItems.map((t) => ({ label: t.label, value: t.value, right: fmtInrCompact(t.value), count: t.count, href: r("items") ? `/items/${t.key}` : undefined }))} />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Line value before GST · count = invoice lines</p>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {r("quotations") && (
          <Panel title="Quotation funnel — 12 months" icon={<FileText className={pi} />} tone="blue" viewAllHref="/quotations">
            <BarList rows={d.quotations.map((s) => ({ label: s.label, value: s.count, count: s.count, right: fmtInrCompact(s.value), color: s.color }))} />
          </Panel>
        )}
        {r("sales-orders") && (
          <Panel title="Waiting for dispatch" icon={<Truck className={pi} />} tone="teal" viewAllHref="/sales-orders">
            <MiniList empty="Every confirmed order is fully dispatched." items={d.toDispatch.map((so) => ({
              key: so.id, href: `/sales-orders/${so.id}`, icon: <ClipboardCheck className={ic} />,
              title: `${so.number} · ${so.party.name}`, sub: `Ordered ${fmtDate(so.date)}`,
              right: <MiniRight value={fmtInrCompact(so.pending)} sub="to dispatch" />,
            }))} />
          </Panel>
        )}
        <Panel title="Recent invoices" icon={<ReceiptText className={pi} />} viewAllHref="/invoices">
          <MiniList empty="No invoices yet." items={d.recentInvoices.map((inv) => {
            const due = invoiceOutstanding(inv);
            return {
              key: inv.id, href: `/invoices/${inv.id}`, icon: <ReceiptText className={ic} />,
              title: `${inv.number} · ${inv.party.name}`,
              sub: `${fmtDate(inv.date)}${due > 0.005 && inv.effective !== "DRAFT" ? ` · ${fmtInrCompact(due)} due` : ""}`,
              subTone: inv.effective === "OVERDUE" ? "red" : "normal",
              right: <MiniRight value={fmtInr0(Number(inv.total))} sub={<Badge status={inv.effective} />} />,
            };
          })} />
        </Panel>
      </div>

      <QuickLinks title="Quick actions" links={quick} />
    </div>
  );
}
