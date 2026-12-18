import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader, Card, Badge } from "@/components/ui";
import { BarChart, StatTile } from "@/components/charts";
import { DataTable } from "@/components/DataTable";
import { fmtMoney } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function SalesAnalyticsPage() {
  await requirePageAccess("analytics");
  const invoices = await prisma.salesInvoice.findMany({
    where: { status: { notIn: ["DRAFT", "CANCELLED"] } },
    include: { party: true, lines: { include: { item: true } } },
  });

  // monthly revenue for the last 12 months
  const months: { label: string; value: number }[] = [];
  const now = new Date();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const label = d.toLocaleString("en-IN", { month: "short" });
    const value = invoices
      .filter((inv) => { const id = new Date(inv.date); return id.getFullYear() === d.getFullYear() && id.getMonth() === d.getMonth(); })
      .reduce((s, inv) => s + Number(inv.total), 0);
    months.push({ label, value });
  }

  const byCustomer = new Map<string, number>();
  for (const inv of invoices) byCustomer.set(inv.party.name, (byCustomer.get(inv.party.name) ?? 0) + Number(inv.total));
  const topCustomers = [...byCustomer.entries()].map(([party, value]) => ({ id: party, party, value })).sort((a, b) => b.value - a.value).slice(0, 8);

  const byItem = new Map<string, { qty: number; value: number }>();
  for (const inv of invoices) for (const l of inv.lines) {
    const name = l.item?.name ?? `Item ${l.itemId}`;
    const cur = byItem.get(name) ?? { qty: 0, value: 0 };
    cur.qty += Number(l.qty); cur.value += Number(l.qty) * Number(l.rate);
    byItem.set(name, cur);
  }
  const topItems = [...byItem.entries()].map(([item, v]) => ({ id: item, item, qty: v.qty, value: v.value })).sort((a, b) => b.value - a.value).slice(0, 8);

  const revenue = invoices.reduce((s, i) => s + Number(i.total), 0);
  const outstanding = invoices.reduce((s, i) => s + Number(i.total) - Number(i.amountPaid), 0);
  const overdue = invoices.filter((i) => i.status === "OVERDUE");
  const overdueValue = overdue.reduce((s, i) => s + Number(i.total) - Number(i.amountPaid), 0);
  const avgInvoice = invoices.length ? revenue / invoices.length : 0;
  const wonLeads = await prisma.lead.count({ where: { status: "WON" } });
  const lostLeads = await prisma.lead.count({ where: { status: "LOST" } });
  const winRate = wonLeads + lostLeads > 0 ? Math.round((wonLeads / (wonLeads + lostLeads)) * 100) : 0;

  return (
    <div>
      <PageHeader title="Sales Analytics" subtitle="Revenue trend, top customers and products — live from posted invoices" />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <StatTile label="Invoiced revenue" value={fmtMoney(revenue)} tone="indigo" sub={`${invoices.length} live invoices`} />
        <StatTile label="Outstanding" value={fmtMoney(outstanding)} tone="amber" sub="not yet collected" />
        <StatTile label="Overdue" value={fmtMoney(overdueValue)} tone="rose" sub={`${overdue.length} invoices past due`} />
        <StatTile label="Avg invoice" value={fmtMoney(avgInvoice)} sub="per live invoice" />
        <StatTile label="Lead win rate" value={`${winRate}%`} tone="emerald" sub={`${wonLeads} won / ${lostLeads} lost`} />
      </div>

      <Card title="Monthly revenue — last 12 months" className="mt-6">
        <BarChart data={months} valueFmt={(v) => fmtMoney(v)} />
      </Card>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card title="Top customers by revenue">
          <DataTable rows={topCustomers} exportName="top-customers"
            columns={[
              { key: "party", label: "Customer", type: "strong" },
              { key: "value", label: "Revenue", type: "money" },
            ]} />
        </Card>
        <Card title="Top products by revenue">
          <DataTable rows={topItems} exportName="top-products"
            columns={[
              { key: "item", label: "Product", type: "strong" },
              { key: "qty", label: "Qty sold", type: "qty" },
              { key: "value", label: "Revenue", type: "money" },
            ]} />
        </Card>
      </div>

      <div className="mt-6 rounded-lg bg-white p-4 ring-1 ring-slate-200">
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">Pipeline snapshot</div>
        <div className="mt-2 flex flex-wrap gap-2">
          {(await prisma.lead.groupBy({ by: ["status"], _count: { _all: true } })).map((g) => (
            <Badge key={g.status} status={g.status} label={`${g.status.replace("_", " ")} · ${g._count._all}`} />
          ))}
        </div>
      </div>
    </div>
  );
}
