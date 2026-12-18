import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PurchaseReturnsPage() {
  await requirePageAccess("purchase-returns");
  const rows = await prisma.purchaseReturn.findMany({ orderBy: { id: "desc" }, include: { party: true, grn: true } });
  const data = rows.map((r) => ({ id: r.id, number: r.number, date: r.date, party: r.party.name, grn: r.grn.number, total: Number(r.total), status: r.status }));
  return (
    <div>
      <PageHeader title="Purchase Returns" subtitle="Return goods to a supplier — processing takes stock OUT"
        actions={<LinkButton href="/purchase-returns/new" label="New Purchase Return" />} />
      <DataTable rows={data} searchKeys={["number", "party", "grn"]} rowHrefPattern="/purchase-returns/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "party", label: "Supplier" },
          { key: "grn", label: "Against GRN" },
          { key: "total", label: "Total", type: "money" },          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
