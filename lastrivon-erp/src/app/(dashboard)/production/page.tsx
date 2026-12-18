import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function ProductionPage() {
  await requirePageAccess("production");
  const rows = await prisma.productionBatch.findMany({ orderBy: { id: "desc" }, include: { item: true, jobcard: true } });
  const data = rows.map((b) => ({
    id: b.id, number: b.number, date: b.date, item: b.item.name,
    qtyPlanned: Number(b.qtyPlanned), qtyProduced: Number(b.qtyProduced), status: b.status, jobcard: b.jobcard?.number ?? "-",
  }));
  return (
    <div>
      <PageHeader title="Production Batches" subtitle="Completing a batch posts finished goods IN and consumes materials OUT"
        actions={<LinkButton href="/production/new" label="New Batch" />} />
      <DataTable rows={data} searchKeys={["number", "item", "jobcard"]} rowHrefPattern="/production/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "item", label: "Producing" },
          { key: "jobcard", label: "Jobcard" },
          { key: "qtyPlanned", label: "Planned", type: "qty" },          { key: "qtyProduced", label: "Produced", type: "qty" },          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
