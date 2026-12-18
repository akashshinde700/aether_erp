import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewProductionBatchPage() {
  await requirePageAccess("production", "write");
  const [items, boms, jobcards] = await Promise.all([
    prisma.item.findMany({ where: { type: { in: ["SEMI_FINISHED", "FINISHED"] } }, orderBy: { code: "asc" } }),
    prisma.bom.findMany({ include: { finishedItem: true } }),
    prisma.jobcard.findMany({ where: { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }, orderBy: { id: "desc" } }),
  ]);
  return (
    <DocForm title="New Production Batch" subtitle="Plan materials from the BOM; completing the batch updates item stock in the master directly"
      endpoint="/api/production" successBase="/production" back="/production" taxMode="plain"
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "itemId", label: "Producing item", type: "select", required: true, opts: items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` })) },
        { key: "bomId", label: "BOM", type: "select", opts: boms.map((b) => ({ value: b.id, label: `${b.code} → ${b.finishedItem.name}` })) },
        { key: "jobcardId", label: "Jobcard", type: "select", opts: jobcards.map((j) => ({ value: j.id, label: `${j.number} · ${j.itemDescription}` })) },
        { key: "qtyPlanned", label: "Qty planned", type: "number", required: true },
        { key: "machineName", label: "Machine", type: "text", placeholder: "LATHE-01" },
      ]}
      lineCols={[
        { key: "itemId", label: "Material item", kind: "item" },
        { key: "qty", label: "Qty planned", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "" }}
    />
  );
}
