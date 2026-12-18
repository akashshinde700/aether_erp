import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtQty, fmtDate, fmtMoney } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { DocLink } from "@/components/DocLink";
import { can } from "@/lib/permissions";
import { GrnAcceptanceForm } from "@/components/GrnAcceptanceForm";

export const dynamic = "force-dynamic";

export default async function GrnDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("grn");
  const canWrite = can(user.role, "grn", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const g = await prisma.gRN.findUnique({
    where: { id: recordId },
    include: {
      party: true, po: true, vendorWorkOrder: { select: { id: true, number: true } }, vendorDeliveryChallan: { select: { id: true, number: true } },
      lines: { include: { item: true, vendorWorkOrderLine: { include: { warehouse: true } } }, orderBy: { id: "asc" } },
    },
  });
  if (!g) notFound();
  return (
    <div className="space-y-5">
      <PageHeader title={`Goods Receipt ${g.number}`} subtitle={`Supplier: ${g.party.name} · accepted quantity only posts available stock`}
        actions={<DocActions backHref="/grn" actions={[
          { label: "Reject", endpoint: `/api/grn/${g.id}/reject`, variant: "danger", hidden: !canWrite || g.status !== "PENDING" || Boolean(g.vendorWorkOrderId), confirm: `Reject ${g.number}?` },
        ]} />} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={g.status} /> },
          { label: "Date", value: fmtDate(g.date) },
          { label: "Against PO", value: <DocLink base="/purchase-orders" doc={g.po} /> },
          { label: "Vendor work order", value: <DocLink base="/vendor-work-orders" doc={g.vendorWorkOrder} /> },
          { label: "Vendor delivery", value: g.vendorDeliveryChallan?.number ?? "-" },
          { label: "Vehicle", value: g.vehicleNo ?? "-" },
          { label: "GSTIN", value: g.party.gstin ?? "-" },
          { label: "Notes", value: g.notes ?? "-" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Item" }, { label: "Code" }, { label: "Qty" }, { label: "Accepted" }, { label: "Rejected" }, { label: "Rate" }]}
            rows={g.lines.map((l) => ({ key: l.id, cells: [l.item.name, l.item.code, fmtQty(Number(l.qty)), fmtQty(Number(l.qtyAccepted)), fmtQty(Number(l.qtyRejected)), l.rate ? fmtMoney(Number(l.rate)) : "-"] }))} />
        </div>
      </div>
      {canWrite && g.status === "PENDING" && <GrnAcceptanceForm grnId={g.id} number={g.number} vendorLinked={Boolean(g.vendorWorkOrderId)} lines={g.lines.map((line) => ({
        id: line.id, item: { code: line.item.code, name: line.item.name }, qty: Number(line.qty), rate: line.rate ? Number(line.rate) : null,
        warehouseLabel: line.vendorWorkOrderLine?.warehouse ? `${line.vendorWorkOrderLine.warehouse.code} · ${line.vendorWorkOrderLine.warehouse.name}` : null,
      }))} />}
    </div>
  );
}
