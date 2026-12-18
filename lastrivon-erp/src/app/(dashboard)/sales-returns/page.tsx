import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function SalesReturnsPage() {
  await requirePageAccess("sales-returns");
  const rows = await prisma.salesReturn.findMany({ orderBy: { id: "desc" }, include: { party: true, invoice: true } });
  const data = rows.map((r) => ({ id: r.id, number: r.number, date: r.date, party: r.party.name, invoice: r.invoice.number, total: Number(r.total), status: r.status }));
  return (
    <div>
      <PageHeader title="Sales Returns" subtitle="Processing a return restores stock — the physical goods come back"
        actions={<LinkButton href="/sales-returns/new" label="New Sales Return" />} />
      <DataTable rows={data} searchKeys={["number", "party", "invoice"]} rowHrefPattern="/sales-returns/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "party", label: "Customer" },
          { key: "invoice", label: "Against invoice" },
          { key: "total", label: "Total", type: "money" },          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
