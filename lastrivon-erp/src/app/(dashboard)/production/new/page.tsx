import { isJobcardScopedRole, jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewProductionBatchPage() {
  const user = await requirePageAccess("production", "write");
  const jcScope = await jobcardWhereForUser(user);
  const [allItems, boms, jobcards] = await Promise.all([
    prisma.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" } }),
    prisma.bom.findMany({ include: { finishedItem: true } }),
    prisma.jobcard.findMany({
      where: { AND: [jcScope, { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }] },
      orderBy: { id: "desc" },
    }),
  ]);
  const producibleItems = allItems.filter((i) => i.type === "SEMI_FINISHED" || i.type === "FINISHED");
  const requireJobcard = isJobcardScopedRole(user.role);
  return (
    <DocForm title="New Production Batch" subtitle="Pick a BOM and leave the material lines empty to plan them from the BOM automatically; completing the batch consumes raw material and adds finished stock"
      endpoint="/api/production" successBase="/production" back="/production" taxMode="plain"
      items={allItems.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "itemId", label: "Producing item", type: "select", required: true, opts: producibleItems.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` })) },
        { key: "bomId", label: "BOM", type: "select", opts: boms.map((b) => ({ value: b.id, label: `${b.code} → ${b.finishedItem.name}` })) },
        { key: "jobcardId", label: "Jobcard", type: "select", required: requireJobcard, opts: jobcards.map((j) => ({ value: j.id, label: `${j.number} · ${j.itemDescription}` })) },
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
