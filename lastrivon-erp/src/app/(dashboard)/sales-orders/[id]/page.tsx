import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { DocLink, DocLinks } from "@/components/DocLink";
import { fmtMoney, fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function SalesOrderDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("sales-orders");
  const canWrite = can(user.role, "sales-orders", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const o = await prisma.salesOrder.findUnique({
    where: { id: recordId },
    include: { party: true, lines: { include: { item: true } }, quotation: true, invoices: true, dispatches: true },
  });
  if (!o) notFound();

  return (
    <div>
      <PageHeader title={`Sales Order ${o.number}`} subtitle={`Customer: ${o.party.name}`}
        actions={<div className="flex flex-wrap items-center gap-2">
          {/* Automation: one click → pre-filled invoice (party, notes, every line). */}
          {canWrite && (o.status === "CONFIRMED" || o.status === "PROCESSING") && (
            <LinkButton href={`/invoices/new?salesOrderId=${o.id}`} label="Create Invoice" variant="secondary" />
          )}
          <DocActions backHref="/sales-orders" actions={[
            { label: "Confirm", endpoint: `/api/sales-orders/${o.id}/confirm`, hidden: !canWrite || o.status !== "DRAFT", confirm: `Confirm ${o.number}?` },
            { label: "Start Processing", endpoint: `/api/sales-orders/${o.id}/process`, hidden: !canWrite || o.status !== "CONFIRMED" },
          ]} />
        </div>} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={o.status} /> },
          { label: "Date", value: fmtDate(o.date) },
          { label: "From quotation", value: <DocLink base="/quotations" doc={o.quotation} /> },
          { label: "GSTIN", value: o.party.gstin ?? "-" },
          { label: "State", value: o.party.stateCode ? String(o.party.stateCode).padStart(2, "0") : "-" },
          { label: "Invoices", value: <DocLinks base="/invoices" docs={o.invoices} /> },
          { label: "Dispatches", value: <DocLinks base="/dispatch" docs={o.dispatches} /> },
        ]} />
        <div className="mt-5">
          <LineTable
            columns={[{ label: "Item" }, { label: "Description" }, { label: "Qty", w: "10%" }, { label: "Dispatched", w: "12%" }, { label: "Rate", w: "12%" }, { label: "Amount", w: "14%" }]}
            rows={o.lines.map((l) => ({
              key: l.id,
              cells: [l.itemId ? (l.item?.code ?? `#${l.itemId}`) : "-", l.description, fmtQty(Number(l.qty)), fmtQty(Number(l.qtyDispatched)), fmtMoney(Number(l.rate)), fmtMoney(Number(l.amount))],
            }))}
          />
          <TotalsBox subtotal={Number(o.subtotal)} cgst={Number(o.cgst)} sgst={Number(o.sgst)} igst={Number(o.igst)} total={Number(o.total)} />
        </div>
      </div>
    </div>
  );
}
