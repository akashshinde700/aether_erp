import { posInt } from "@/lib/api";
import { productionBatchAccessError, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { MiniForm } from "@/components/MiniForm";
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
    include: { item: true, jobcard: true, bom: true, materials: { include: { item: true } } },
  });
  if (!b) notFound();
  if (await productionBatchAccessError(user, b)) notFound();
  const canWrite = can(user.role, "production", "write");
  return (
    <div>
      <PageHeader title={`Production Batch ${b.number}`} subtitle={`${b.item.name} · completion updates stock in the item master directly`}
        actions={canWrite && (b.status === "PLANNED" || b.status === "IN_PROGRESS") ? (
          <MiniForm label="Complete Batch" title={`Complete ${b.number}`} endpoint={`/api/production/${b.id}/complete`}
            fields={[
              { key: "qtyProduced", label: `Qty produced (planned ${Number(b.qtyPlanned)})`, type: "number", required: true, defaultValue: Number(b.qtyPlanned) },
              { key: "qtyRejected", label: "Qty rejected", type: "number", defaultValue: 0 },
            ]} submitLabel="Complete (posts stock)" />
        ) : undefined} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={b.status} /> },
          { label: "Date", value: fmtDate(b.date) },
          { label: "Producing", value: b.item.name },
          { label: "BOM", value: <DocLink base="/boms" doc={b.bom} /> },
          { label: "Jobcard", value: <DocLink base="/jobcards" doc={b.jobcard} /> },
          { label: "Machine", value: b.machineName ?? "-" },
          { label: "Qty planned", value: fmtQty(Number(b.qtyPlanned)) },
          { label: "Qty produced", value: <span className="font-bold text-indigo-700">{fmtQty(Number(b.qtyProduced))}</span> },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Material" }, { label: "Planned" }, { label: "Consumed" }]}
            rows={b.materials.map((m) => ({ key: m.id, cells: [`${m.item.code} · ${m.item.name}`, fmtQty(Number(m.qtyPlanned)), fmtQty(Number(m.qtyConsumed))] }))} />
        </div>
        {b.notes && <p className="mt-3 text-sm text-slate-500">{b.notes}</p>}
      </div>
    </div>
  );
}
