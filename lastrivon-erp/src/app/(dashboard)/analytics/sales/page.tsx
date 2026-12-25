import { requirePageAccess } from "@/lib/scoping";
import { leadStatusLabel } from "@/lib/crm";
import { prisma } from "@/lib/db";
import { PageHeader, Card, Badge, LinkButton } from "@/components/ui";
import { BarChart, StatTile } from "@/components/charts";
import { DataTable } from "@/components/DataTable";
import { fmtMoney } from "@/lib/format";
import { invoiceOutstanding, POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { monthlyNetRevenue, overdueInvoices } from "@/lib/salesAnalytics";

export const dynamic = "force-dynamic";

export default async function SalesAnalyticsPage() {
  await requirePageAccess("analytics-sales");
  const invoices = await prisma.salesInvoice.findMany({
    where: { status: { in: POSTED_INVOICE_STATUSES } },
    include: { party: true, lines: { include: { item: true } }, salesReturns: { where: { status: "PROCESSED" }, include: { lines: { include: { item: true } } } } },
  });

  const now = new Date();
  const months = monthlyNetRevenue(invoices, 12, now).map(({ label, value }) => ({ label, value }));

  const byCustomer = new Map<string, number>();
  for (const inv of invoices) {
    byCustomer.set(inv.party.name, (byCustomer.get(inv.party.name) ?? 0) + Number(inv.total) - Number(inv.amountReturned));
  }
  const topCustomers = [...byCustomer.entries()].map(([party, value]) => ({ id: party, party, value })).sort((a, b) => b.value - a.value).slice(0, 8);

  const byItem = new Map<string, { qty: number; value: number }>();
  for (const inv of invoices) {
    for (const line of inv.lines) {
      const name = line.item?.name ?? `Item ${line.itemId}`;
      const current = byItem.get(name) ?? { qty: 0, value: 0 };
      const gross = Number(line.amount);
      const discount = Number(inv.subtotal) > 0 ? Number(inv.discount) * gross / Number(inv.subtotal) : 0;
      current.qty += Number(line.qty);
      current.value += gross - discount;
      byItem.set(name, current);
    }
    for (const ret of inv.salesReturns) for (const line of ret.lines) {
      const item = inv.lines.find((candidate) => candidate.id === line.invoiceLineId);
      const name = line.item?.name ?? item?.item?.name ?? `Item ${line.itemId}`;
      const current = byItem.get(name) ?? { qty: 0, value: 0 };
      const gross = Number(line.amount);
      const discount = Number(ret.subtotal) > 0 ? Number(ret.discount) * gross / Number(ret.subtotal) : 0;
      current.qty -= Number(line.qty);
      current.value -= gross - discount;
      byItem.set(name, current);
    }
  }
  const topItems = [...byItem.entries()].map(([item, v]) => ({ id: item, item, qty: v.qty, value: v.value })).sort((a, b) => b.value - a.value).slice(0, 8);

  const revenue = invoices.reduce((sum, inv) => sum + Number(inv.total) - Number(inv.amountReturned), 0);
  const outstanding = invoices.reduce((sum, inv) => sum + invoiceOutstanding(inv), 0);
  // Only invoices whose effective status is OVERDUE (not merely old, not due today).
  const overdue = overdueInvoices(invoices, now);
  const overdueValue = overdue.reduce((sum, inv) => sum + invoiceOutstanding(inv), 0);
  const avgInvoice = invoices.length ? revenue / invoices.length : 0;
  // Win rate is measured on closed CRM deals (won vs lost, including lost to a competitor).
  const wonDeals = await prisma.deal.count({ where: { stage: "WON" } });
  const lostDeals = await prisma.deal.count({ where: { stage: { in: ["LOST", "LOST_TO_COMPETITION"] } } });
  const winRate = wonDeals + lostDeals > 0 ? Math.round((wonDeals / (wonDeals + lostDeals)) * 100) : 0;

  return (
    <div>
      <PageHeader title="Sales Analytics" subtitle="GST-inclusive revenue net of processed returns · product value is pre-GST taxable value net of prorated discounts/returns"
        actions={<LinkButton href="/sales" label="Sales dashboard" variant="secondary" />} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <StatTile label="Net invoiced revenue" value={fmtMoney(revenue)} tone="indigo" sub={`${invoices.length} posted invoices, less returns`} />
        <StatTile label="Outstanding" value={fmtMoney(outstanding)} tone="amber" sub="not yet collected" />
        <StatTile label="Overdue" value={fmtMoney(overdueValue)} tone="rose" sub={`${overdue.length} invoices past due`} />
        <StatTile label="Avg net invoice" value={fmtMoney(avgInvoice)} sub="net revenue / posted invoices" />
        <StatTile label="Deal win rate" value={`${winRate}%`} tone="emerald" sub={`${wonDeals} won / ${lostDeals} lost`} />
      </div>

      <Card title="Monthly revenue — last 12 months" className="mt-6">
        <BarChart data={months} valueFmt={(v) => fmtMoney(v)} />
      </Card>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card title="Top customers by net revenue (incl. GST)">
          <DataTable rows={topCustomers} exportName="top-customers"
            columns={[
              { key: "party", label: "Customer", type: "strong" },
              { key: "value", label: "Revenue", type: "money" },
            ]} />
        </Card>
        <Card title="Top products by net taxable value (excl. GST)">
          <DataTable rows={topItems} exportName="top-products"
            columns={[
              { key: "item", label: "Product", type: "strong" },
              { key: "qty", label: "Qty sold", type: "qty" },
              { key: "value", label: "Taxable value", type: "money" },
            ]} />
        </Card>
      </div>

      <div className="mt-6 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">Leads by status</div>
        <div className="mt-2 flex flex-wrap gap-2">
          {(await prisma.lead.groupBy({ by: ["status"], _count: { _all: true } })).map((g) => (
            <Badge key={g.status} status={g.status} label={`${leadStatusLabel(g.status)} · ${g._count._all}`} />
          ))}
        </div>
      </div>
    </div>
  );
}
