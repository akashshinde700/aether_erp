import { posInt } from "@/lib/api";
import { productionBatchAccessError, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { ProductionCompletionForm, ProductionReworkForm } from "@/components/ProductionCompletionForm";
import { DocLink } from "@/components/DocLink";
import { fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function ProductionDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("production");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const b = await prisma.productionBatch.findUnique({
    where: { id: recordId },
    include: {
      item: true, jobcard: true, bom: true,
      finishedWarehouse: true, reworkOfBatch: { select: { id: true, number: true } },
      reworkBatches: { select: { id: true, number: true, status: true, qtyPlanned: true }, orderBy: { id: "desc" } },
      materials: { include: { item: true, warehouse: true }, orderBy: { id: "asc" } },
    },
  });
  if (!b) notFound();
  if (await productionBatchAccessError(user, b)) notFound();
  const canWrite = can(user.role, "production", "write");
  const warehouses = canWrite ? await prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }) : [];
  const reservedRework = b.reworkBatches.filter((row) => row.status !== "CANCELLED").reduce((sum, row) => sum + Number(row.qtyPlanned), 0);
  const reworkRemaining = Math.max(0, Math.round((Number(b.qtyRejected) - reservedRework) * 1000) / 1000);
  return (
    <div className="space-y-5">
      <PageHeader title={`Production Batch ${b.number}`} subtitle={`${b.item.name} · actual consumption and good-only output post in one transaction`} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={b.status} /> },
          { label: "Date", value: fmtDate(b.date) },
          { label: "Producing", value: b.item.name },
          { label: "BOM", value: <DocLink base="/boms" doc={b.bom} /> },
          { label: "Jobcard", value: <DocLink base="/jobcards" doc={b.jobcard} /> },
          { label: "Rework of", value: <DocLink base="/production" doc={b.reworkOfBatch} /> },
          { label: "Finished warehouse", value: b.finishedWarehouse ? `${b.finishedWarehouse.code} · ${b.finishedWarehouse.name}` : "Default at completion" },
          { label: "Machine", value: b.machineName ?? "-" },
          { label: "Qty planned", value: fmtQty(Number(b.qtyPlanned)) },
          { label: "Good produced", value: <span className="font-bold text-indigo-700">{fmtQty(Number(b.qtyProduced))}</span> },
          { label: "Rejected (not stocked)", value: fmtQty(Number(b.qtyRejected)) },
          { label: "Rework reason", value: b.reworkReason ?? "-" },
        ]} />
        {!!b.reworkBatches.length && <p className="mt-3 text-xs text-slate-500">Linked rework: {b.reworkBatches.map((row) => <span key={row.id} className="mr-2"><DocLink base="/production" doc={row} /> ({row.status}, planned {fmtQty(Number(row.qtyPlanned))})</span>)}</p>}
        <div className="mt-5">
          <LineTable columns={[{ label: "Leaf material / BOM path" }, { label: "Planned" }, { label: "Actually consumed" }, { label: "Warehouse" }, { label: "Variance reason" }]}
            rows={b.materials.map((m) => ({ key: m.id, cells: [
              <span key="item"><span>{`${m.item.code} · ${m.item.name}`}</span>{m.bomPath && <span className="mt-1 block max-w-md text-[10px] text-slate-400">{m.bomPath}</span>}</span>,
              fmtQty(Number(m.qtyPlanned)), fmtQty(Number(m.qtyConsumed)), m.warehouse?.code ?? "-", m.consumptionReason ?? "-",
            ] }))} />
        </div>
        {b.notes && <p className="mt-3 whitespace-pre-wrap text-sm text-slate-500">{b.notes}</p>}
      </div>
      {canWrite && ["PLANNED", "IN_PROGRESS"].includes(b.status) && <ProductionCompletionForm batchId={b.id} number={b.number} qtyPlanned={Number(b.qtyPlanned)} materials={b.materials.map((material) => ({
        id: material.id,
        item: { code: material.item.code, name: material.item.name },
        qtyPlanned: Number(material.qtyPlanned),
        qtyConsumed: Number(material.qtyConsumed),
        bomPath: material.bomPath,
        warehouseId: material.warehouseId,
      }))} warehouses={warehouses} finishedWarehouseId={b.finishedWarehouseId} />}
      {canWrite && b.status === "COMPLETED" && reworkRemaining > 0 && <ProductionReworkForm batchId={b.id} remaining={reworkRemaining} defaultWarehouseId={b.finishedWarehouseId} />}
    </div>
  );
}
