import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PurchaseOrdersPage() {
  const user = await requirePageAccess("purchase-orders");
  const rows = await prisma.purchaseOrder.findMany({ orderBy: { id: "desc" }, include: { party: true } });
  const data = rows.map((o) => ({ id: o.id, number: o.number, date: o.date, expectedDate: o.expectedDate, party: o.party.name, total: Number(o.total), status: o.status }));
  return (
    <div>
      <PageHeader title="Purchase Orders" subtitle="Draft → submit → approval → receipts; a PO alone never moves stock"
        actions={can(user.role, "purchase-orders", "write") ? <LinkButton href="/purchase-orders/new" label="New Purchase Order" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "party"]} rowHrefPattern="/purchase-orders/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "expectedDate", label: "Expected", type: "date" },          { key: "party", label: "Supplier" },
          { key: "total", label: "Total (incl GST)", type: "money" },          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
