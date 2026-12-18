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

export default async function QuotationDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("quotations");
  const canConvert = can(user.role, "sales-orders", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const q = await prisma.quotation.findUnique({
    where: { id: recordId },
    include: { party: true, lines: { include: { item: true } }, salesOrder: true },
  });
  if (!q) notFound();

  return (
    <div>
      <PageHeader title={`Quotation ${q.number}`} subtitle={`Customer: ${q.party.name}`}
        actions={<div className="flex flex-wrap items-center gap-2">
          <LinkButton href={`/quotations/${q.id}/print`} label="🖨 Print" variant="secondary" />
          <DocActions backHref="/quotations" actions={[
          { label: "Convert to Sales Order", endpoint: `/api/quotations/${q.id}/convert`, variant: "primary", hidden: !canConvert || (q.status !== "SENT" && q.status !== "APPROVED"),
            confirm: `Create a confirmed sales order from ${q.number}?` },
        ]} /></div>} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={q.status} /> },
          { label: "Date", value: fmtDate(q.date) },
          { label: "Valid till", value: fmtDate(q.validTill) },
          { label: "GSTIN", value: q.party.gstin ?? "-" },
          { label: "State", value: q.party.stateCode ? String(q.party.stateCode).padStart(2, "0") : "-" },
          { label: "Converted to", value: <DocLink base="/sales-orders" doc={q.salesOrder} /> },
        ]} />
        <div className="mt-5">
          <LineTable
            columns={[{ label: "Item" }, { label: "Description" }, { label: "Qty", w: "10%" }, { label: "Rate", w: "12%" }, { label: "Amount", w: "14%" }]}
            rows={q.lines.map((l) => ({
              key: l.id,
              cells: [l.itemId ? (l.item?.code ?? `#${l.itemId}`) : "-", l.description, fmtQty(Number(l.qty)), fmtMoney(Number(l.rate)), fmtMoney(Number(l.amount))],
            }))}
          />
          <TotalsBox subtotal={Number(q.subtotal)} cgst={Number(q.cgst)} sgst={Number(q.sgst)} igst={Number(q.igst)} total={Number(q.total)}
            extra={Number(q.discount) ? [{ label: "Discount", value: fmtMoney(Number(q.discount)) }] : undefined} />
        </div>
        {q.notes && <p className="mt-4 text-sm text-slate-500">{q.notes}</p>}
      </div>
    </div>
  );
}
