import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewPurchaseOrderPage() {
  await requirePageAccess("purchase-orders", "write");
  const [parties, items] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "SUPPLIER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { in: ["RAW_MATERIAL", "CONSUMABLE", "SEMI_FINISHED"] } }, orderBy: { code: "asc" } }),
  ]);
  return (
    <DocForm title="New Purchase Order" subtitle="Submit for approval; goods receipt (GRN) brings stock in"
      endpoint="/api/purchase-orders" successBase="/purchase-orders" back="/purchase-orders"
      usePurchaseRate taxMode="plain"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "partyId", label: "Supplier", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "PO date", type: "date", required: true },
        { key: "expectedDate", label: "Expected delivery", type: "date" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "description", label: "Description", kind: "text" },
        { key: "qty", label: "Qty", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
      ]}
      lineInit={{ itemId: "", description: "", qty: "", rate: "" }}
    />
  );
}
