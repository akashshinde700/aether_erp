import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { DocLinks } from "@/components/DocLink";
import { fmtMoney, fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function PurchaseOrderDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("purchase-orders");
  const canWrite = can(user.role, "purchase-orders", "write");
  const canApprove = isManager(user);
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const o = await prisma.purchaseOrder.findUnique({ where: { id: recordId }, include: { party: true, lines: { include: { item: true } }, grns: true } });
  if (!o) notFound();
  return (
    <div>
      <PageHeader title={`Purchase Order ${o.number}`} subtitle={`Supplier: ${o.party.name}`}
        actions={<DocActions backHref="/purchase-orders" actions={[
          { label: "Submit for approval", endpoint: `/api/purchase-orders/${o.id}/submit`, hidden: !canWrite || o.status !== "DRAFT" },
          { label: "Approve", endpoint: `/api/purchase-orders/${o.id}/approve`, variant: "success", hidden: !canApprove || o.status !== "PENDING_APPROVAL", confirm: `Approve ${o.number}?` },
          { label: "Reject", endpoint: `/api/purchase-orders/${o.id}/reject`, variant: "danger", hidden: !canApprove || o.status !== "PENDING_APPROVAL", confirm: `Reject ${o.number}?` },
        ]} />} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={o.status} /> },
          { label: "Date", value: fmtDate(o.date) },
          { label: "Expected", value: fmtDate(o.expectedDate) },
          { label: "GRNs", value: <DocLinks base="/grn" docs={o.grns} /> },
          { label: "Approved at", value: fmtDate(o.approvedAt) },
          { label: "GSTIN", value: o.party.gstin ?? "-" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Item" }, { label: "Description" }, { label: "Qty" }, { label: "Received" }, { label: "Rate" }, { label: "Amount" }]}
            rows={o.lines.map((l) => ({ key: l.id, cells: [l.itemId ? (l.item?.code ?? `#${l.itemId}`) : "-", l.description, fmtQty(Number(l.qty)), fmtQty(Number(l.qtyReceived)), fmtMoney(Number(l.rate)), fmtMoney(Number(l.amount))] }))} />
          <TotalsBox subtotal={Number(o.subtotal)} total={Number(o.total)} extra={[{ label: "GST", value: fmtMoney(Number(o.gstTotal)) }]} />
        </div>
      </div>
    </div>
  );
}
