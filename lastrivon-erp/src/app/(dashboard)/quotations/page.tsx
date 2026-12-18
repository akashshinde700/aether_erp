import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function QuotationsPage() {
  await requirePageAccess("quotations");
  const rows = await prisma.quotation.findMany({ orderBy: { id: "desc" }, include: { party: true } });
  const data = rows.map((q) => ({
    id: q.id, number: q.number, date: q.date, party: q.party.name,
    total: Number(q.total), status: q.status, validTill: q.validTill,
  }));
  return (
    <div>
      <PageHeader title="Quotations" subtitle="Offers sent to customers — convert winners into sales orders"
        actions={<LinkButton href="/quotations/new" label="New Quotation" />} />
      <DataTable
        rows={data} searchKeys={["number", "party"]} rowHrefPattern="/quotations/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "party", label: "Customer" },
          { key: "validTill", label: "Valid till", type: "date" },          { key: "total", label: "Total", type: "money" },          { key: "status", label: "Status", type: "status" },
        ]}
      />
    </div>
  );
}
