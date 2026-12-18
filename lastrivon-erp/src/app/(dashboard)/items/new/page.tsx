import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { EntityForm } from "@/components/EntityForm";

export const dynamic = "force-dynamic";

export default async function NewItemPage() {
  await requirePageAccess("items", "write");
  const [cats, uoms] = await Promise.all([
    prisma.itemCategory.findMany(),
    prisma.uom.findMany(),
  ]);
  return (
    <EntityForm
      title="New Item" subtitle="Item master with inventory defaults"
      endpoint="/api/items" successHref="/items" back="/items"
      fields={[
        { key: "code", label: "Code", type: "text", placeholder: "RB-25MM-SS304" },
        { key: "name", label: "Name", type: "text", required: true, col: 2 },
        { key: "type", label: "Type", type: "select", defaultValue: "RAW_MATERIAL",
          opts: [
            { value: "RAW_MATERIAL", label: "Raw material" }, { value: "SEMI_FINISHED", label: "Semi-finished" },
            { value: "FINISHED", label: "Finished good" }, { value: "CONSUMABLE", label: "Consumable" },
            { value: "SERVICE", label: "Service" },
          ] },
        { key: "categoryId", label: "Category", type: "select", defaultValue: "",
          opts: cats.map((c) => ({ value: c.id, label: c.name })) },
        { key: "uomId", label: "UOM", type: "select", defaultValue: "",
          opts: uoms.map((u) => ({ value: u.id, label: `${u.code} — ${u.name}` })) },
        { key: "hsnCode", label: "HSN code", type: "text", placeholder: "7218 (blank = opens an approval task that reminds you in a week)" },
        { key: "gstRate", label: "GST %", type: "number", defaultValue: 18 },
        { key: "purchaseRate", label: "Purchase rate (₹)", type: "number", defaultValue: 0 },
        { key: "saleRate", label: "Sale rate (₹)", type: "number", defaultValue: 0 },
        { key: "minStock", label: "Min stock", type: "number", defaultValue: 0 },
        { key: "weightKg", label: "Weight per piece (kg)", type: "number" },
        { key: "metal", label: "Metal", type: "text", placeholder: "SS 304" },
        { key: "shape", label: "Shape", type: "text", placeholder: "roundbar" },
        { key: "size", label: "Size", type: "text", placeholder: "25mm / 2×4 in" },
        { key: "hsnUrgency", label: "HSN urgency (if HSN unknown)", type: "select", defaultValue: "OPTIONAL",
          opts: [{ value: "OPTIONAL", label: "Optional" }, { value: "URGENT", label: "Urgent" }] },
        { key: "description", label: "Description", type: "textarea", col: 2 },
      ]}
    />
  );
}
