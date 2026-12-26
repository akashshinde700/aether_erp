import { notFound, redirect } from "next/navigation";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PO_AMENDABLE_STATUSES, PO_EDITABLE_STATUSES } from "@/server/api/purchaseFlow";
import { PurchaseOrderForm, type PoInitial } from "../../new/PurchaseOrderForm";
import { loadPurchaseOrderFormData } from "../../_formData";

export const dynamic = "force-dynamic";

const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : "");

/**
 * Round 6: edit a DRAFT / REJECTED purchase order, or amend an APPROVED / partly received one (the
 * same form; the server applies the receipt floors and the re-approval rule). Any other status goes
 * back to the order.
 */
export default async function EditPurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("purchase-orders", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const po = await prisma.purchaseOrder.findUnique({
    where: { id: recordId },
    include: {
      lines: {
        orderBy: { id: "asc" },
        include: { grnLines: { select: { grn: { select: { status: true } } } } },
      },
    },
  });
  if (!po) notFound();
  const mode = PO_EDITABLE_STATUSES.includes(po.status) ? "edit" : PO_AMENDABLE_STATUSES.includes(po.status) ? "amend" : null;
  if (!mode) redirect(`/purchase-orders/${po.id}`);

  const data = await loadPurchaseOrderFormData({ partyId: po.partyId, itemIds: po.lines.map((l) => l.itemId), projectId: po.projectId });
  const initial: PoInitial = {
    id: po.id,
    number: po.number,
    status: po.status,
    amendmentNo: po.amendmentNo,
    partyId: po.partyId,
    date: day(po.date),
    expectedDate: day(po.expectedDate),
    notes: po.notes ?? "",
    receiptTolerancePct: Number(po.receiptTolerancePct),
    projectId: po.projectId,
    terms: po.terms ?? "",
    shipToName: po.shipToName ?? "",
    shipToAddress: po.shipToAddress ?? "",
    shipToStateCode: po.shipToStateCode,
    discount: Number(po.discount),
    freight: Number(po.freight),
    freightGstRate: Number(po.freightGstRate),
    pnf: Number(po.pnf),
    pnfGstRate: Number(po.pnfGstRate),
    lines: po.lines.map((l) => ({
      id: l.id,
      itemId: l.itemId,
      description: l.description,
      qty: Number(l.qty),
      rate: Number(l.rate),
      discountPct: Number(l.discountPct),
      gstRate: Number(l.gstRate),
      deliveryDate: l.deliveryDate ? day(l.deliveryDate) : null,
      requisitionLineId: l.requisitionLineId,
      floor: Math.round((Number(l.qtyReceived) + Number(l.qtyShortClosed)) * 1000) / 1000,
      locked: Number(l.qtyReceived) > 0 || l.grnLines.some((g) => g.grn.status === "ACCEPTED" || g.grn.status === "PENDING"),
    })),
  };
  return (
    <PurchaseOrderForm
      key={`${po.id}:${po.amendmentNo}:${po.status}`}
      mode={mode}
      initial={initial}
      parties={data.parties.map((p) => ({ id: p.id, code: p.code, name: p.name, stateCode: p.stateCode }))}
      items={data.items}
      projects={data.projects}
      vendorTerms={data.vendorTerms}
      defaultPartyId={po.partyId}
      back={`/purchase-orders/${po.id}`}
      indentRequired={data.indentRequired}
      companyStateCode={data.companyStateCode}
      defaultTerms={data.defaultTerms}
    />
  );
}
