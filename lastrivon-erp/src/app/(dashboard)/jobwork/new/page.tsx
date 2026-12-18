import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewJobworkPage() {
  await requirePageAccess("jobwork", "write");
  const [parties, items, warehouses] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "SUPPLIER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
    prisma.warehouse.findMany({ where: { isActive: true }, orderBy: { id: "asc" } }),
  ]);
  const mainStore = warehouses.find((w) => w.code === "WH-MAIN");
  return (
    <DocForm title="New Jobwork Challan" subtitle="Creating issues the material OUT of the chosen store immediately; returns come back to the same store"
      endpoint="/api/jobwork" successBase="/jobwork" back="/jobwork" taxMode="plain"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "partyId", label: "Vendor (processor)", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Issue date", type: "date", required: true },
        { key: "warehouseId", label: "Send from warehouse", type: "select", required: true, defaultValue: mainStore?.id, opts: warehouses.map((w) => ({ value: w.id, label: w.name })) },
        { key: "expectedReturnDate", label: "Expected return", type: "date", hint: "A return-pending reminder fires 3 days after this date if material is still outstanding" },
        { key: "drawingRef", label: "Drawing ref", type: "text", placeholder: "DRG-1042 / Rev B" },
        { key: "notes", label: "Instructions to vendor", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "qtySent", label: "Qty sent", kind: "number" },
        { key: "rate", label: "Processing rate", kind: "number" },
      ]}
      lineInit={{ itemId: "", qtySent: "", rate: "" }}
    />
  );
}
