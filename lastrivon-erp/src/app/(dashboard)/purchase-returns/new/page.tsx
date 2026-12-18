import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewPurchaseReturnPage() {
  await requirePageAccess("purchase-returns", "write");
  const [grns, items] = await Promise.all([
    prisma.gRN.findMany({ where: { status: "ACCEPTED" }, include: { party: true }, orderBy: { id: "desc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
  ]);
  return (
    <DocForm title="New Purchase Return" subtitle="Against an accepted GRN; processing posts stock OUT"
      endpoint="/api/purchase-returns" successBase="/purchase-returns" back="/purchase-returns" taxMode="plain"
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "grnId", label: "Against GRN", type: "select", required: true, opts: grns.map((g) => ({ value: g.id, label: `${g.number} · ${g.party.name}` })) },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item", kind: "item" },
        { key: "qty", label: "Qty returned", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "", rate: "" }}
    />
  );
}
