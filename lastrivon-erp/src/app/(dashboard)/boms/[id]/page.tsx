import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { fmtQty } from "@/lib/format";
import { explodeBom } from "@/lib/bom";
import { BomExplosion } from "@/components/BomExplosion";

export const dynamic = "force-dynamic";

export default async function BomDetail({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("boms");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const b = await prisma.bom.findUnique({ where: { id: recordId }, include: { finishedItem: true, items: { include: { item: true } }, batches: true } });
  if (!b) notFound();
  let explosion: Awaited<ReturnType<typeof explodeBom>> | null = null;
  let explosionError = "";
  try {
    explosion = await explodeBom(b.id, 1);
  } catch (error) {
    explosionError = error instanceof Error ? error.message : "BOM explosion failed";
  }
  return (
    <div className="space-y-5">
      <PageHeader title={`BOM ${b.code} · ${b.name}`} subtitle={`Produces: ${b.finishedItem.name}`} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Finished item", value: `${b.finishedItem.code} · ${b.finishedItem.name}` },
          { label: "Components", value: b.items.length },
          { label: "Batches using this BOM", value: b.batches.length },
          { label: "Notes", value: b.notes ?? "-" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Component" }, { label: "Code" }, { label: "Qty per unit" }]}
            rows={b.items.map((i) => ({ key: i.id, cells: [i.item.name, i.item.code, fmtQty(Number(i.qty))] }))} />
        </div>
      </div>
      {explosion ? <BomExplosion bomId={b.id} initialData={explosion} /> : (
        <p className="rounded-xl bg-rose-50 p-4 text-sm text-rose-700 ring-1 ring-rose-200">{explosionError}</p>
      )}
    </div>
  );
}
