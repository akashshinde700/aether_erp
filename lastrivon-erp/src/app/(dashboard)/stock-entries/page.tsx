import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function StockEntriesPage() {
  await requirePageAccess("stock-entries");
  const rows = await prisma.stockEntry.findMany({ orderBy: { id: "desc" }, include: { warehouse: true, lines: true } });
  const data = rows.map((s) => ({ id: s.id, number: s.number, date: s.date, warehouse: s.warehouse.name, type: s.type, lines: s.lines.length, status: s.status }));
  return (
    <div>
      <PageHeader title="Stock Entries" subtitle="Opening balances and manual adjustments (positive qty in, negative out)"
        actions={<LinkButton href="/stock-entries/new" label="New Stock Entry" />} />
      <DataTable rows={data} searchKeys={["number", "warehouse"]} rowHrefPattern="/stock-entries/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "warehouse", label: "Warehouse" },
          { key: "type", label: "Type", type: "status" },
          { key: "lines", label: "Lines" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
