import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { PageHeader, Card, Badge } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { SimpleAttachmentPanel } from "@/components/SimpleAttachmentPanel";
import { getSessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { fmtMoney, fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function VendorBillDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [vb, user] = await Promise.all([
    prisma.vendorBill.findUnique({
      where: { id: Number(id) },
      include: { party: true, grn: true, lines: true },
    }),
    getSessionUser(),
  ]);
  if (!vb) notFound();
  const attachments = await prisma.attachment.findMany({
    where: { refType: "VENDOR_BILL", refId: vb.id },
    orderBy: { createdAt: "desc" },
  });
  const role = (user?.role ?? "STAFF") as any;
  const outstanding = Number(vb.total) - Number(vb.amountPaid);

  return (
    <div>
      <PageHeader title={`Vendor Bill ${vb.number}`} subtitle={`${vb.party.name} — posted bills raise the payable; payments settle it`}
        actions={
          <DocActions backHref="/vendor-bills" actions={[
            { label: "Post to ledger", endpoint: `/api/vendor-bills/${vb.id}/post`, variant: "primary", hidden: vb.status !== "DRAFT",
              confirm: `Post ${vb.number} to the general ledger? A balanced journal (Dr Stock + Dr Input GST, Cr Creditors) is raised.` },
            { label: "Record payment", endpoint: `/api/vendor-bills/${vb.id}/pay`, variant: "success", hidden: !["POSTED", "PARTIALLY_PAID"].includes(vb.status),
              body: { amount: Math.round(outstanding * 100) / 100, mode: "BANK" },
              confirm: `Pay ₹${outstanding.toFixed(2)} to ${vb.party.name}? A payment voucher (Dr Creditors, Cr Bank) is posted.` },
            { label: "Cancel bill", endpoint: `/api/vendor-bills/${vb.id}/cancel`, variant: "danger", hidden: ["PAID", "CANCELLED"].includes(vb.status),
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
          { label: "Linked GRN", value: vb.grn ? vb.grn.number : "-" },
          { label: "Paid so far", value: fmtMoney(Number(vb.amountPaid)) },
          { label: "Outstanding", value: fmtMoney(outstanding) },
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
          { label: "GST 18%", value: fmtMoney(Number(vb.gstTotal)) },
          { label: "Paid", value: fmtMoney(Number(vb.amountPaid)) },
          { label: "Outstanding", value: fmtMoney(outstanding) },
        ]} />
      </Card>

      <div className="mt-6">
        <SimpleAttachmentPanel
          refType="VENDOR_BILL" refId={vb.id} attachments={attachments}
          heading="Vendor's bill copy (PDF/photo)"
          uploadLabel="Upload bill"
          emptyText="No scanned bill from the vendor yet — upload the bill copy the vendor shared."
          canUpload={can(role, "vendor-bills", "write")} />
      </div>
    </div>
  );
}
