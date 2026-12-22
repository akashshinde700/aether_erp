import { posInt } from "@/lib/api";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { PageHeader, Card, Badge } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { SimpleAttachmentPanel } from "@/components/SimpleAttachmentPanel";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { DocLink } from "@/components/DocLink";
import { fmtMoney, fmtDate } from "@/lib/format";
import { OPEN_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";

export const dynamic = "force-dynamic";

export default async function VendorBillDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("vendor-bills");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const vb = await prisma.vendorBill.findUnique({
    where: { id: recordId },
    include: { party: true, grn: true, lines: true, purchaseReturns: { select: { id: true, status: true } }, payments: { orderBy: { date: "asc" } } },
  });
  if (!vb) notFound();
  const attachments = await prisma.attachment.findMany({
    where: { refType: "VENDOR_BILL", refId: vb.id },
    orderBy: { createdAt: "desc" },
    select: { id: true, filename: true, mimeType: true, size: true, category: true, refType: true, refId: true, uploadedById: true, createdAt: true },
  });
  const canWrite = can(user.role, "vendor-bills", "write");
  const canPay = can(user.role, "payments", "write");
  const outstanding = vendorBillOutstanding(vb);
  const grnReturns = vb.grnId ? await prisma.purchaseReturn.count({ where: { grnId: vb.grnId, status: { not: "CANCELLED" } } }) : 0;
  const hasLinkedReturns = grnReturns > 0 || vb.purchaseReturns.some((ret) => ret.status !== "CANCELLED");

  return (
    <div>
      <PageHeader title={`Vendor Bill ${vb.number}`} subtitle={`${vb.party.name} — payments and processed purchase returns reduce the payable`}
        actions={
          <DocActions backHref="/vendor-bills" actions={[
            { label: "Post to ledger", endpoint: `/api/vendor-bills/${vb.id}/post`, variant: "primary", hidden: !canWrite || vb.status !== "DRAFT",
              confirm: `Post ${vb.number} to the general ledger? A balanced journal clears any linked GRN accrual and posts Input GST & Creditors.` },
            { label: "Record payment", endpoint: `/api/vendor-bills/${vb.id}/pay`, variant: "success", hidden: !canPay || !OPEN_VENDOR_BILL_STATUSES.includes(vb.status) || outstanding <= 0,
              body: { amount: Math.round(outstanding * 100) / 100, mode: "BANK" },
              confirm: `Pay ₹${outstanding.toFixed(2)} to ${vb.party.name}? A payment voucher (Dr Creditors, Cr Bank) is posted.` },
            { label: "Cancel bill", endpoint: `/api/vendor-bills/${vb.id}/cancel`, variant: "danger", hidden: !canWrite || vb.status === "CANCELLED" || Number(vb.amountPaid) > 0 || hasLinkedReturns,
              confirm: `Cancel bill ${vb.number}?` },
          ]} />
        } />

      <div className="rounded-lg bg-white p-5 ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Bill No.", value: vb.number },
          { label: "Supplier", value: vb.party.name },
          { label: "Date", value: fmtDate(vb.date) },
          { label: "Due date", value: fmtDate(vb.dueDate) },
          { label: "Status", value: <Badge status={vb.status} /> },
          { label: "Linked GRN", value: <DocLink base="/grn" doc={vb.grn} /> },
          { label: "Paid so far", value: fmtMoney(Number(vb.amountPaid)) },
          { label: "Processed returns", value: fmtMoney(Number(vb.amountReturned)) },
          { label: "Net outstanding", value: fmtMoney(outstanding) },
        ]} />
        {vb.notes && <p className="mt-4 text-sm text-slate-600">{vb.notes}</p>}
      </div>

      <Card title="Bill lines" className="mt-6">
        <LineTable
          columns={[{ label: "Description" }, { label: "Qty" }, { label: "Rate" }, { label: "Amount" }]}
          rows={vb.lines.map((l) => ({
            key: l.id,
            cells: [l.description, Number(l.qty).toLocaleString("en-IN"), fmtMoney(Number(l.rate)), fmtMoney(Number(l.amount))],
          }))} />
        <TotalsBox subtotal={Number(vb.subtotal)} total={Number(vb.total)} extra={[
          { label: "GST", value: fmtMoney(Number(vb.gstTotal)) },
          { label: "Paid", value: fmtMoney(Number(vb.amountPaid)) },
          { label: "Processed returns", value: fmtMoney(Number(vb.amountReturned)) },
          { label: "Net outstanding", value: fmtMoney(outstanding) },
        ]} />
      </Card>

      {vb.payments.length > 0 && (
        <Card title="Payments" className="mt-6">
          <LineTable
            columns={[{ label: "Voucher" }, { label: "Date" }, { label: "Mode" }, { label: "Reference" }, { label: "Amount" }]}
            rows={vb.payments.map((p) => ({
              key: p.id,
              cells: [p.number, fmtDate(p.date), p.mode, p.reference ?? "-", fmtMoney(Number(p.amount))],
            }))} />
        </Card>
      )}

      <div className="mt-6">
        <SimpleAttachmentPanel
          refType="VENDOR_BILL" refId={vb.id} attachments={attachments}
          heading="Vendor's bill copy (PDF/photo)"
          uploadLabel="Upload bill"
          emptyText="No scanned bill from the vendor yet — upload the bill copy the vendor shared."
          canUpload={canWrite} />
      </div>
    </div>
  );
}
