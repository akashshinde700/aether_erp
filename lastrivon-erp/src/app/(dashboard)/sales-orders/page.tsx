import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function SalesOrdersPage() {
  const user = await requirePageAccess("sales-orders");
  const rows = await prisma.salesOrder.findMany({ orderBy: { id: "desc" }, include: { party: true, lines: true } });
  const data = rows.map((o) => ({
    id: o.id, number: o.number, date: o.date, party: o.party.name,
    total: Number(o.total), status: o.status, lines: o.lines.length,
    qty: o.lines.reduce((s, l) => s + Number(l.qty), 0),
  }));
  return (
    <div>
      <PageHeader title="Sales Orders" subtitle="Confirmed customer orders feeding dispatch and invoicing"
        actions={can(user.role, "sales-orders", "write") ? <LinkButton href="/sales-orders/new" label="New Sales Order" /> : undefined} />
      <DataTable
        rows={data} searchKeys={["number", "party"]} rowHrefPattern="/sales-orders/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "party", label: "Customer" },
          { key: "lines", label: "Lines" },
          { key: "qty", label: "Total qty" },
          { key: "total", label: "Total", type: "money" },          { key: "status", label: "Status", type: "status" },
        ]}
      />
    </div>
  );
}
