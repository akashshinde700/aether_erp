import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewGrnPage() {
  await requirePageAccess("grn", "write");
  const [parties, items, pos] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "SUPPLIER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { in: ["RAW_MATERIAL", "CONSUMABLE", "SEMI_FINISHED"] } }, orderBy: { code: "asc" } }),
    prisma.purchaseOrder.findMany({ where: { status: { in: ["APPROVED", "PARTIALLY_RECEIVED"] } }, include: { party: true } }),
  ]);
  return (
    <DocForm title="New Goods Receipt" subtitle="Accept posts stock IN to RM Store and a Dr Stock / Cr GRN Clearing (2110) journal"
      endpoint="/api/grn" successBase="/grn" back="/grn" taxMode="plain" usePurchaseRate
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "partyId", label: "Supplier", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Receipt date", type: "date", required: true },
        { key: "poId", label: "Against PO (optional)", type: "select", opts: pos.map((p) => ({ value: p.id, label: `${p.number} · ${p.party.name}` })) },
        { key: "vehicleNo", label: "Vehicle no", type: "text" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "qty", label: "Qty received", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "", rate: "" }}
    />
  );
}
