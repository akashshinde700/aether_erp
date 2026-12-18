import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewStockEntryPage() {
  await requirePageAccess("stock-entries", "write");
  const [items, warehouses] = await Promise.all([
    prisma.item.findMany({ orderBy: { code: "asc" } }),
    prisma.warehouse.findMany(),
  ]);
  return (
    <DocForm title="New Stock Entry" subtitle="Opening (qty positive) or adjustment (negative qty removes stock)"
      endpoint="/api/stock-entries" successBase="/stock-entries" back="/stock-entries" taxMode="plain"
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "warehouseId", label: "Warehouse", type: "select", required: true, opts: warehouses.map((w) => ({ value: w.id, label: w.name })) },
        { key: "type", label: "Type", type: "select", defaultValue: "OPENING", opts: [{ value: "OPENING", label: "Opening balance" }, { value: "ADJUSTMENT", label: "Adjustment" }] },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "qty", label: "Qty (+in / -out)", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "" }}
    />
  );
}
