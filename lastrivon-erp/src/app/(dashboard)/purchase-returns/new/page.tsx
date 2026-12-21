import { todayISO } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { SourceReturnForm } from "@/components/SourceReturnForm";
import { remainingQuantities } from "@/lib/returnSource";

export const dynamic = "force-dynamic";

export default async function NewPurchaseReturnPage() {
  await requirePageAccess("purchase-returns", "write");
  const grns = await prisma.gRN.findMany({
    where: { status: "ACCEPTED" },
    include: { party: true, lines: { include: { item: true, warehouse: true }, orderBy: { id: "asc" } } },
    orderBy: { id: "desc" },
    take: 100,
  });
  const priorReturns = await prisma.purchaseReturn.findMany({
    where: { grnId: { in: grns.map((grn) => grn.id) }, status: { not: "CANCELLED" } },
    include: { lines: true },
  });
  const documents = grns.flatMap((grn) => {
    const acceptedLines = grn.lines.map((line) => ({ ...line, qty: line.qtyAccepted }));
    const remaining = remainingQuantities(
      acceptedLines,
      priorReturns.filter((ret) => ret.grnId === grn.id).flatMap((ret) => ret.lines.map((line) => ({
        itemId: line.itemId, qty: line.qty, sourceId: line.grnLineId,
      }))),
      new Set(grn.lines.map((line) => line.itemId)),
      "GRN",
      false,
    );
    const lines = grn.lines.flatMap((line) => {
      const available = Math.max(0, remaining.get(line.id) ?? 0);
      if (Number(line.qtyAccepted) <= 0 || available <= 0.0005) return [];
      return [{
        id: line.id,
        itemId: line.itemId,
        description: `${line.item.code} · ${line.item.name}`,
        qty: available,
        sourceQty: Number(line.qtyAccepted),
        rate: Number(line.rate ?? 0),
        gstRate: line.gstRate === null ? null : Number(line.gstRate),
        warehouse: line.warehouse?.name ?? "Legacy warehouse — resolved on save",
      }];
    });
    return lines.length ? [{ id: grn.id, number: grn.number, party: grn.party.name, lines }] : [];
  });

  return (
    <div>
      <PageHeader title="New Purchase Return" subtitle="Available quantities exclude earlier returns · processing posts stock OUT from the original receipt warehouse" />
      <SourceReturnForm mode="purchase" documents={documents} endpoint="/api/purchase-returns" successBase="/purchase-returns" defaultDate={todayISO()} />
    </div>
  );
}
