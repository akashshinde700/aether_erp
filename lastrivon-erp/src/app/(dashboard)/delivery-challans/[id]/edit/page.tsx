import { notFound, redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtDateInput } from "@/lib/format";
import { DeliveryChallanForm, type DcFormValues } from "@/components/dc/DeliveryChallanForm";
import { loadChallanFormData } from "../../_data";

export const dynamic = "force-dynamic";

const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export default async function EditDeliveryChallanPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("delivery-challans", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const dc = await prisma.deliveryChallan.findUnique({ where: { id: recordId }, include: { lines: { orderBy: { id: "asc" } } } });
  if (!dc) notFound();
  if (dc.status !== "DRAFT") redirect(`/delivery-challans/${dc.id}`);

  const data = await loadChallanFormData({
    includeIds: { partyId: dc.partyId, itemIds: dc.lines.map((l) => l.itemId).filter((x): x is number => Boolean(x)) },
  });
  // Keep references that are no longer "open" selectable on the draft that already uses them.
  if (dc.salesOrderId && !data.salesOrders.some((x) => x.id === dc.salesOrderId)) {
    const so = await prisma.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { party: { select: { name: true } } } });
    if (so) data.salesOrders.unshift({ id: so.id, label: `${so.number} · ${so.party.name}`, partyId: so.partyId });
  }
  if (dc.jobcardId && !data.jobcards.some((x) => x.id === dc.jobcardId)) {
    const jc = await prisma.jobcard.findUnique({ where: { id: dc.jobcardId }, select: { id: true, number: true, itemDescription: true, partyId: true } });
    if (jc) data.jobcards.unshift({ id: jc.id, label: `${jc.number} · ${jc.itemDescription}`, partyId: jc.partyId });
  }
  if (dc.invoiceId && !data.invoices.some((x) => x.id === dc.invoiceId)) {
    const inv = await prisma.salesInvoice.findUnique({ where: { id: dc.invoiceId }, include: { party: { select: { name: true } } } });
    if (inv) data.invoices.unshift({ id: inv.id, label: `${inv.number} · ${inv.party.name}`, partyId: inv.partyId });
  }

  const values: DcFormValues = {
    partyId: String(dc.partyId),
    date: fmtDateInput(dc.date),
    purpose: dc.purpose,
    challanType: dc.challanType,
    expectedReturnDate: fmtDateInput(dc.expectedReturnDate),
    warehouseId: s(dc.warehouseId ?? data.defaultWarehouseId),
    shipToName: s(dc.shipToName),
    shipToAddress: s(dc.shipToAddress),
    shipToStateCode: s(dc.shipToStateCode),
    referenceNo: s(dc.referenceNo),
    referenceDate: fmtDateInput(dc.referenceDate),
    transportMode: s(dc.transportMode),
    transporterName: s(dc.transporterName),
    vehicleNo: s(dc.vehicleNo),
    lrNo: s(dc.lrNo),
    ewayBillNo: s(dc.ewayBillNo),
    driverName: s(dc.driverName),
    driverPhone: s(dc.driverPhone),
    salesOrderId: s(dc.salesOrderId),
    jobcardId: s(dc.jobcardId),
    invoiceId: s(dc.invoiceId),
    notes: s(dc.notes),
    terms: s(dc.terms),
    lines: dc.lines.map((l) => ({
      itemId: s(l.itemId),
      description: l.description,
      hsnCode: s(l.hsnCode),
      uom: s(l.uom),
      qty: String(Number(l.qty)),
      rate: String(Number(l.rate)),
      gstRate: String(Number(l.gstRate)),
      remarks: s(l.remarks),
    })),
  };

  return (
    <DeliveryChallanForm
      mode="edit"
      challanId={dc.id}
      challanNumber={dc.number}
      initial={values}
      parties={data.parties}
      items={data.items}
      warehouses={data.warehouses}
      salesOrders={data.salesOrders}
      jobcards={data.jobcards}
      invoices={data.invoices}
      stock={data.stock}
      states={data.states}
    />
  );
}
