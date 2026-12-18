import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewSalesOrderPage() {
  await requirePageAccess("sales-orders", "write");
  const [parties, items] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
  ]);
  return (
    <DocForm
      title="New Sales Order" subtitle="Customer order — starts in draft, then confirm to release for dispatch"
      endpoint="/api/sales-orders" successBase="/sales-orders" back="/sales-orders"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({
        id: i.id, code: i.code, name: i.name,
        saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate),
      }))}
      taxMode="gst"
      headers={[
        { key: "partyId", label: "Customer", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Date", type: "date", required: true },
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
