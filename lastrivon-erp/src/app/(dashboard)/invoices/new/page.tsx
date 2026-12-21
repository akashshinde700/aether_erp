import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewInvoicePage({ searchParams }: { searchParams: Promise<{ salesOrderId?: string }> }) {
  await requirePageAccess("invoices", "write");
  const sp = await searchParams;
  const salesOrderId = sp.salesOrderId ? Number(sp.salesOrderId) : null;
  const [parties, items, transactions, jobcards, so] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { not: "RAW_MATERIAL" } }, orderBy: { code: "asc" } }),
    prisma.jobworkTransaction.findMany({ where: { cancelledAt: null }, orderBy: { id: "desc" }, take: 100, include: { inwardParty: true, outwardParty: true, billToParty: true, originalBillToParty: true } }),
    prisma.jobcard.findMany({ where: { transactionId: { not: null }, status: { not: "CANCELLED" } }, orderBy: { id: "desc" }, take: 100, include: { transaction: { select: { id: true, number: true, billToPartyId: true } }, inwardMovement: { select: { id: true, itemDescription: true, lotBatchNo: true } } } }),
    // "Create invoice from sales order" automation: prefill party, notes and every line.
    salesOrderId
      ? prisma.salesOrder.findUnique({ where: { id: salesOrderId }, include: { party: true, lines: true } })
      : Promise.resolve(null),
  ]);
  const fromSo = so && so.status !== "CANCELLED" ? so : null;
  return (
    <DocForm
      title="New Sales Invoice" subtitle={fromSo ? `Pre-filled from ${fromSo.number} — review quantities and issue when ready` : "Bill To is independent from Inward and Outward · linked invoices use the latest confirmed Bill To Party and its state/GSTIN · Issue posts the existing balanced GL journal"}
      endpoint="/api/invoices" successBase="/invoices" back={fromSo ? `/sales-orders/${fromSo.id}` : "/invoices"}
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({
        id: i.id, code: i.code, name: i.name,
        saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate),
      }))}
      taxMode="gst"
      defaults={fromSo ? { partyId: fromSo.partyId, notes: `Against ${fromSo.number}` } : undefined}
      defaultLines={fromSo?.lines.length ? fromSo.lines.map((l) => ({
        itemId: l.itemId ?? "", description: l.description ?? "", qty: Number(l.qty), rate: Number(l.rate ?? 0),
      })) : undefined}
      headers={[
        { key: "transactionId", label: "Jobwork transaction", type: "select", hint: "Optional — pick when billing a jobwork (customer-material) job. Links invoice, jobcard and inward row together.", opts: [{ value: "", label: "— Not linked (direct sale) —" }, ...transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Bill To ${transaction.billToParty.name} · Outward ${transaction.outwardParty.name}` }))] },
        { key: "jobcardId", label: "Jobcard link", type: "select", hint: "Required when a jobwork transaction is selected.", opts: [{ value: "", label: "— Select linked Jobcard —" }, ...jobcards.map((jobcard) => ({ value: jobcard.id, label: `${jobcard.number} · ${jobcard.transaction?.number ?? ""} · Inward #${jobcard.inwardMovementId ?? jobcard.inwardMovement?.id ?? "-"} · ${jobcard.inwardMovement?.itemDescription ?? jobcard.itemDescription}` }))] },
        { key: "partyId", label: "Customer (bill to)", type: "select", required: true, hint: "The party named on the invoice. GST is computed from this party's state.", opts: parties.map((p) => ({ value: p.id, label: `${p.name}${p.gstin ? ` · ${p.gstin}` : ""}${p.city ? ` · ${p.city}` : ""}` })) },
        { key: "date", label: "Invoice date", type: "date", required: true },
        { key: "dueDate", label: "Due date", type: "date" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item / Material ID", kind: "item" },
        { key: "description", label: "Description", kind: "text" },
        { key: "qty", label: "Qty", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
      ]}
      lineInit={{ itemId: "", description: "", qty: "", rate: "" }}
    />
  );
}
