import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewQuotationPage() {
  await requirePageAccess("quotations", "write");
  const [parties, items] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
  ]);
  const itemOpts = items.map((i) => ({
    id: i.id, code: i.code, name: i.name,
    saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0),
    gstRate: Number(i.gstRate), weightKg: i.weightKg ? Number(i.weightKg) : null,
  }));
  return (
    <DocForm
      title="New Quotation" subtitle="Quote to a customer — GST split computed from the party's state"
      endpoint="/api/quotations" successBase="/quotations" back="/quotations"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={itemOpts} taxMode="gst"
      headers={[
        { key: "partyId", label: "Customer", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "validTill", label: "Valid till", type: "date" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "description", label: "Description", kind: "text", placeholder: "Auto from item" },
        { key: "qty", label: "Qty", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
      ]}
      lineInit={{ itemId: "", description: "", qty: "", rate: "" }}
    />
  );
}
