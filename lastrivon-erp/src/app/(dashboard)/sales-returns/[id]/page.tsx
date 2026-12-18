import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { DocLink } from "@/components/DocLink";
import { fmtMoney, fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function SalesReturnDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("sales-returns");
  const canWrite = can(user.role, "sales-returns", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const r = await prisma.salesReturn.findUnique({
    where: { id: recordId },
    include: {
      party: true, invoice: true, creditDebitNotes: true,
      lines: { include: { item: true, warehouse: true, invoiceLine: true, sourceDispatchLine: true } },
    },
  });
  if (!r) notFound();
  return (
    <div>
      <PageHeader title={`Sales Return ${r.number}`} subtitle={`Customer: ${r.party.name}`}
        actions={<DocActions backHref="/sales-returns" actions={[
          { label: "Process (restore stock IN)", endpoint: `/api/sales-returns/${r.id}/process`, variant: "primary", hidden: !canWrite || (r.status !== "DRAFT" && r.status !== "APPROVED"), confirm: `Process ${r.number}? Returned goods come back into stock.` },
        ]} />} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={r.status} /> },
          { label: "Date", value: fmtDate(r.date) },
          { label: "Against invoice", value: <DocLink base="/invoices" doc={r.invoice} /> },
          { label: "Reason", value: r.reason ?? "-" },
          { label: "Discount / round-off", value: `${fmtMoney(Number(r.discount))} / ${fmtMoney(Number(r.roundOff))}` },
          { label: "Linked credit note", value: r.creditDebitNotes.map((note) => note.number).join(", ") || "Created on processing" },
        ]} />
        <div className="mt-5">
          <LineTable columns={[{ label: "Item" }, { label: "Source lines" }, { label: "Warehouse" }, { label: "Qty" }, { label: "Rate" }, { label: "GST" }, { label: "Amount" }]}
            rows={r.lines.map((l) => ({
              key: l.id,
              cells: [
                l.item.name,
                `Invoice ${l.invoiceLineId ?? "legacy"} / Dispatch ${l.sourceDispatchLineId ?? "legacy"}`,
                l.warehouse?.name ?? "Unresolved legacy",
                fmtQty(Number(l.qty)), fmtMoney(Number(l.rate)), `${Number(l.gstRate)}%`, fmtMoney(Number(l.amount)),
              ],
            }))} />
          <TotalsBox subtotal={Number(r.subtotal)} cgst={Number(r.cgst)} sgst={Number(r.sgst)} igst={Number(r.igst)} total={Number(r.total)} />
        </div>
      </div>
    </div>
  );
}
