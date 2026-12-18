import { isJobcardScopedRole, jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";
import { posInt } from "@/lib/api";

export const dynamic = "force-dynamic";

export default async function NewProductionBatchPage({ searchParams }: { searchParams: Promise<{ bomId?: string; qty?: string }> }) {
  const user = await requirePageAccess("production", "write");
  const params = await searchParams;
  const requestedBomId = posInt(params.bomId);
  const requestedQty = Number(params.qty ?? 0);
  const jcScope = await jobcardWhereForUser(user);
  const [allItems, boms, jobcards, warehouses] = await Promise.all([
    prisma.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" } }),
    prisma.bom.findMany({ include: { finishedItem: true } }),
    prisma.jobcard.findMany({
      where: { AND: [jcScope, { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }] },
      orderBy: { id: "desc" },
    }),
    prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
  ]);
  const producibleItems = allItems.filter((i) => i.type === "SEMI_FINISHED" || i.type === "FINISHED");
  const selectedBom = boms.find((bom) => bom.id === requestedBomId);
  const requireJobcard = isJobcardScopedRole(user.role);
  return (
    <DocForm title="New Production Batch" subtitle="Pick a BOM and leave material lines empty to explode every subassembly to leaf materials. At completion, enter actual consumption; only good output enters finished stock."
      endpoint="/api/production" successBase="/production" back="/production" taxMode="plain"
      items={allItems.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "itemId", label: "Producing item", type: "select", required: true, defaultValue: selectedBom?.finishedItemId ?? "", opts: producibleItems.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` })) },
        { key: "bomId", label: "BOM", type: "select", defaultValue: selectedBom?.id ?? "", opts: boms.map((b) => ({ value: b.id, label: `${b.code} → ${b.finishedItem.name}` })) },
        { key: "jobcardId", label: "Jobcard", type: "select", required: requireJobcard, opts: jobcards.map((j) => ({ value: j.id, label: `${j.number} · ${j.itemDescription}` })) },
        { key: "qtyPlanned", label: "Qty planned", type: "number", required: true, defaultValue: Number.isFinite(requestedQty) && requestedQty > 0 ? requestedQty : "" },
        { key: "machineName", label: "Machine", type: "text", placeholder: "LATHE-01" },
        { key: "finishedWarehouseId", label: "Produce into warehouse", type: "select", opts: warehouses.map((warehouse) => ({ value: warehouse.id, label: `${warehouse.code} · ${warehouse.name}` })) },
      ]}
      lineCols={[
        { key: "itemId", label: "Material item", kind: "item" },
        { key: "qty", label: "Qty planned", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "" }}
    />
  );
}
