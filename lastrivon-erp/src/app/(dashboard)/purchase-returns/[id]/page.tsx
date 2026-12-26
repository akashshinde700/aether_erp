import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { DocLink } from "@/components/DocLink";
import { fmtMoney, fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function PurchaseReturnDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("purchase-returns");
  const canWrite = can(user.role, "purchase-returns", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const r = await prisma.purchaseReturn.findUnique({
    where: { id: recordId },
    include: { party: true, grn: true, vendorBill: true, creditDebitNotes: true, lines: { include: { item: true, warehouse: true, grnLine: true } } },
  });
  if (!r) notFound();
  return (
    <div>
      <PageHeader title={`Purchase Return ${r.number}`} subtitle={`Supplier: ${r.party.name}`}
        actions={<div className="flex flex-wrap items-center justify-end gap-2">
          <LinkButton href={`/purchase-returns/${r.id}/print`} label="Print debit note" variant="secondary" />
          <DocActions backHref="/purchase-returns" actions={[
            { label: "Process (stock OUT)", endpoint: `/api/purchase-returns/${r.id}/process`, variant: "primary", hidden: !canWrite || (r.status !== "DRAFT" && r.status !== "APPROVED"), confirm: `Process ${r.number}? Stock goes OUT back to supplier.` },
          ]} />
        </div>} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={r.status} /> },
          { label: "Date", value: fmtDate(r.date) },
          { label: "Against GRN", value: <DocLink base="/grn" doc={r.grn} /> },
          { label: "Vendor bill", value: r.vendorBill ? <DocLink base="/vendor-bills" doc={r.vendorBill} /> : "Unbilled / legacy unreconciled" },
          { label: "Notes", value: r.notes ?? "-" },
          { label: "Linked supplier credit note", value: r.creditDebitNotes.map((note) => note.number).join(", ") || "Created on processing" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Item" }, { label: "GRN line" }, { label: "Warehouse" }, { label: "Qty" }, { label: "Rate" }, { label: "GST" }, { label: "Amount" }]}
            rows={r.lines.map((l) => ({
              key: l.id,
              cells: [
                l.item.name, l.grnLineId ?? "Legacy", l.warehouse?.name ?? "Unresolved legacy",
                fmtQty(Number(l.qty)), fmtMoney(Number(l.rate)), `${Number(l.gstRate)}%`, fmtMoney(Number(l.amount)),
              ],
            }))} />
          <TotalsBox subtotal={Number(r.subtotal)} cgst={Number(r.cgst)} sgst={Number(r.sgst)} igst={Number(r.igst)} total={Number(r.total)} />
        </div>
      </div>
    </div>
  );
}
