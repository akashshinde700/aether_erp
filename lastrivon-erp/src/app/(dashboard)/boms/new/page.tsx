import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewBomPage() {
  await requirePageAccess("boms", "write");
  const items = await prisma.item.findMany({ orderBy: { code: "asc" } });
  const itemOpts = items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }));
  return (
    <DocForm title="New BOM" subtitle="Pick the finished item and list its components"
      endpoint="/api/boms" successBase="/boms" back="/boms" taxMode="plain" items={itemOpts}
      headers={[
        { key: "code", label: "BOM code", type: "text", placeholder: "BOM-FL-DN50", required: true },
        { key: "name", label: "Name", type: "text", placeholder: "Flange DN50 SS304", required: true },
        { key: "finishedItemId", label: "Finished item", type: "select", required: true, opts: items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` })) },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Component item", kind: "item" },
        { key: "qty", label: "Qty per unit", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "" }}
    />
  );
}
