import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewInvoicePage() {
  await requirePageAccess("invoices", "write");
  const [parties, items, transactions, jobcards] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { not: "RAW_MATERIAL" } }, orderBy: { code: "asc" } }),
    prisma.jobworkTransaction.findMany({ where: { cancelledAt: null }, orderBy: { id: "desc" }, take: 100, include: { inwardParty: true, outwardParty: true, billToParty: true, originalBillToParty: true } }),
    prisma.jobcard.findMany({ where: { transactionId: { not: null }, status: { not: "CANCELLED" } }, orderBy: { id: "desc" }, take: 100, include: { transaction: { select: { id: true, number: true, billToPartyId: true } }, inwardMovement: { select: { id: true, itemDescription: true, lotBatchNo: true } } } }),
  ]);
  return (
    <DocForm
      title="New Sales Invoice" subtitle="Bill To is independent from Inward and Outward · linked invoices use the latest confirmed Bill To Party and its state/GSTIN · Issue posts the existing balanced GL journal"
      endpoint="/api/invoices" successBase="/invoices" back="/invoices"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({
        id: i.id, code: i.code, name: i.name,
        saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate),
      }))}
      taxMode="gst"
      headers={[
        { key: "transactionId", label: "Jobwork Transaction (optional)", type: "select", opts: [{ value: "", label: "— Unlinked legacy invoice —" }, ...transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Bill To ${transaction.billToParty.name} · Outward ${transaction.outwardParty.name}` }))] },
        { key: "jobcardId", label: "Jobcard / Inward link (required with transaction)", type: "select", opts: [{ value: "", label: "— Select linked Jobcard —" }, ...jobcards.map((jobcard) => ({ value: jobcard.id, label: `${jobcard.number} · ${jobcard.transaction?.number ?? ""} · Inward #${jobcard.inwardMovementId ?? jobcard.inwardMovement?.id ?? "-"} · ${jobcard.inwardMovement?.itemDescription ?? jobcard.itemDescription}` }))] },
        { key: "partyId", label: "Bill To Party (latest confirmed)", type: "select", required: true, opts: parties.map((p) => ({ value: p.id, label: `${p.name}${p.gstin ? ` · ${p.gstin}` : ""}${p.city ? ` · ${p.city}` : ""}` })) },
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
