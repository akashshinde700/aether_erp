import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { stockByItem } from "@/lib/stock";

export const dynamic = "force-dynamic";

export default async function ItemsPage() {
  const user = await requirePageAccess("items");
  const [rows, stock] = await Promise.all([
    prisma.item.findMany({ orderBy: { code: "asc" }, include: { uom: true, category: true } }),
    stockByItem(),
  ]);
  const data = rows.map((i) => ({
    id: i.id, code: i.code, name: i.name, type: i.type,
    hsnCode: i.hsnCode ?? "", saleRate: Number(i.saleRate ?? 0),
    minStock: Number(i.minStock ?? 0), stock: stock[i.id] ?? 0,
    uom: i.uom?.code ?? "-", category: i.category?.name ?? "-",
    metal: i.metal ?? "", size: i.size ?? "", shape: i.shape ?? "",
    stockUom: `${(stock[i.id] ?? 0).toLocaleString("en-IN")} ${i.uom?.code ?? ""}`.trim(),
  }));
  // one item code per material+size — the filters slice by material, size and type
  const distinct = (key: "metal" | "size" | "shape") => [...new Set(data.map((r) => r[key]).filter(Boolean))].sort();
  return (
    <div>
      <PageHeader title="Items" subtitle="One code per material & size — filter the catalogue by metal, size or type"
        actions={can(user.role, "items", "write") ? <LinkButton href="/items/new" label="New Item" /> : undefined} />
      <DataTable
        rows={data} searchKeys={["code", "name", "hsnCode", "metal", "size", "shape"]} rowHrefPattern="/items/"
        exportName="items"
        filters={[
          { key: "metal", label: "Material", options: distinct("metal").map((v) => ({ value: v, label: v })) },
          { key: "size", label: "Size", options: distinct("size").map((v) => ({ value: v, label: v })) },
          { key: "type", label: "Type", options: ["RAW_MATERIAL", "SEMI_FINISHED", "FINISHED", "CONSUMABLE", "SERVICE"].map((v) => ({ value: v, label: v.replace("_", " ").toLowerCase() })) },
        ]}
        columns={[
          { key: "code", label: "Code" },
          { key: "name", label: "Name", type: "strong" },
          { key: "metal", label: "Material" },
          { key: "size", label: "Size" },
          { key: "type", label: "Type", type: "badge" },
          { key: "category", label: "Category" },
          { key: "hsnCode", label: "HSN" },
          { key: "stockUom", label: "Stock", type: "text" },
          { key: "saleRate", label: "Sale rate", type: "money" },
        ]}
      />
    </div>
  );
}
