import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function WarehousesPage() {
  const user = await requirePageAccess("warehouses");
  const rows = await prisma.warehouse.findMany({ orderBy: { code: "asc" } });
  const ledger = await prisma.stockLedger.findMany({ select: { warehouseId: true, qtyIn: true, qtyOut: true } });
  const stock: Record<number, number> = {};
  for (const l of ledger) stock[l.warehouseId] = (stock[l.warehouseId] ?? 0) + Number(l.qtyIn) - Number(l.qtyOut);
  const data = rows.map((w) => ({ id: w.id, code: w.code, name: w.name, stock: stock[w.id] ?? 0, movements: ledger.filter((l) => l.warehouseId === w.id).length }));
  return (
    <div>
      <PageHeader title="Warehouses" subtitle="Physical stock locations"
        actions={can(user.role, "warehouses", "write") ? <LinkButton href="/warehouses/new" label="New Warehouse" /> : undefined} />
      <DataTable rows={data} searchKeys={["code", "name"]} columns={[
        { key: "code", label: "Code" },
        { key: "name", label: "Name", type: "strong" },
        { key: "stock", label: "Total qty on hand", type: "num" },        { key: "movements", label: "Movements" },
      ]} />
    </div>
  );
}
