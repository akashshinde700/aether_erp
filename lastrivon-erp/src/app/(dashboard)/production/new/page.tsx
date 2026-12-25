import { isJobcardScopedRole, jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";
import { posInt } from "@/lib/api";
import { isManager } from "@/lib/auth";
import { getControls } from "@/lib/controls";
import { fmtQty } from "@/lib/format";
import { isWorkOrderReleased } from "@/server/api/issueGates";
import { productionCapFor } from "@/server/api/productionCreate";
import { bomSelectOptions } from "./bomOptions";

export const dynamic = "force-dynamic";

export default async function NewProductionBatchPage({ searchParams }: { searchParams: Promise<{ bomId?: string; qty?: string; jobcardId?: string }> }) {
  const user = await requirePageAccess("production", "write");
  const params = await searchParams;
  const requestedBomId = posInt(params.bomId);
  const requestedQty = Number(params.qty ?? 0);
  const jcScope = await jobcardWhereForUser(user);
  const [allItems, bomRows, openJobcards, warehouses, controls] = await Promise.all([
    prisma.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" } }),
    prisma.bom.findMany({
      select: {
        id: true, code: true, isActive: true, status: true, projectId: true, finishedItemId: true,
        finishedItem: { select: { name: true } }, project: { select: { code: true } },
      },
    }),
    prisma.jobcard.findMany({
      where: { AND: [jcScope, { status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }] },
      orderBy: { id: "desc" },
    }),
    prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
    getControls(),
  ]);
  // Round 3 · B8a: with requireWorkOrderRelease on, production is planned only for released work
  // orders (a work order already IN_PROGRESS is grandfathered).
  const jobcards = controls.requireWorkOrderRelease ? openJobcards.filter((j) => isWorkOrderReleased(j)) : openJobcards;
  const picked = jobcards.find((j) => j.id === posInt(params.jobcardId)) ?? null;
  const cap = picked ? await productionCapFor(prisma, picked, controls) : null;

  // A work order's BOMs: standard ones plus its project's; its own BOM stays pickable even when it
  // has been superseded since (in-flight work keeps its revision).
  const boms = bomRows
    .filter((b) => !picked || b.projectId === null || b.projectId === picked.projectId)
    .map((b) => (picked && b.id === picked.bomId ? { ...b, status: null } : b));
  const producibleItems = allItems.filter((i) => i.type === "SEMI_FINISHED" || i.type === "FINISHED");
  const selectedBom = boms.find((bom) => bom.id === (requestedBomId ?? picked?.bomId ?? null));
  const requireJobcard = isJobcardScopedRole(user.role);
  const manager = isManager(user);
  const qtyDefault = Number.isFinite(requestedQty) && requestedQty > 0
    ? requestedQty
    : cap && cap.qtyOrdered - cap.planned > 0 ? Math.round((cap.qtyOrdered - cap.planned) * 1000) / 1000 : "";
  const capHint = cap
    ? `${cap.number}: ${fmtQty(cap.planned)} of ${fmtQty(cap.qtyOrdered)} already planned or made; the cap is ${fmtQty(cap.cap)}`
      + `${cap.tolerancePct > 0 ? ` (+${fmtQty(cap.tolerancePct)}% tolerance)` : ""}. Rework batches and sub-assembly batches of other items don't count.`
    : `Planned batches of a work order may total its quantity${controls.productionTolerancePct > 0 ? ` plus ${fmtQty(controls.productionTolerancePct)}%` : ""}; above that an Admin or Manager gives a reason.`;
  const defaults: Record<string, string | number> = picked
    ? {
      jobcardId: picked.id,
      ...(picked.itemId ? { itemId: picked.itemId } : {}),
      ...(selectedBom ? { bomId: selectedBom.id } : {}),
    }
    : {};
  return (
    <DocForm key={picked?.id ?? "blank"} title="New Production Batch" subtitle="Pick a BOM and leave material lines empty to explode every subassembly to leaf materials. At completion, enter actual consumption; only good output enters finished stock."
      endpoint="/api/production" successBase="/production" back="/production" taxMode="plain"
      items={allItems.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      defaults={defaults}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "itemId", label: "Producing item", type: "select", required: true, defaultValue: selectedBom?.finishedItemId ?? "", opts: producibleItems.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` })) },
        { key: "bomId", label: "BOM", type: "select", defaultValue: selectedBom?.id ?? "", opts: bomSelectOptions(boms),
          hint: "Active BOMs first. An inactive alternate can still be used — the batch notes record it." },
        { key: "alternateBomReason", label: "Alternate BOM reason", type: "text", placeholder: "Needed for an inactive alternate BOM (Admin / Manager may skip)" },
        { key: "jobcardId", label: "Jobcard", type: "select", required: requireJobcard, opts: jobcards.map((j) => ({ value: j.id, label: `${j.number} · ${j.itemDescription}` })),
          hint: controls.requireWorkOrderRelease ? "Only released work orders are listed." : undefined },
        { key: "qtyPlanned", label: "Qty planned", type: "number", required: true, defaultValue: qtyDefault, hint: capHint },
        ...(manager
          ? [{ key: "overrideReason", label: "Over-production reason", type: "text" as const, placeholder: "Only when planning above the work order's cap" }]
          : []),
        { key: "machineName", label: "Machine", type: "text", placeholder: "LATHE-01" },
        { key: "finishedWarehouseId", label: "Produce into warehouse", type: "select", opts: warehouses.map((warehouse) => ({ value: warehouse.id, label: `${warehouse.code} · ${warehouse.name}` })) },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Material item", kind: "item" },
        { key: "qty", label: "Qty planned", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "" }}
    />
  );
}
