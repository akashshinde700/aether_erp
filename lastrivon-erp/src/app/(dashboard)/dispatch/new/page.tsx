import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";
import { DISPATCHABLE_INVOICE_STATUSES } from "@/lib/invoice";

export const dynamic = "force-dynamic";

export default async function NewDispatchPage() {
  await requirePageAccess("dispatch", "write");
  const [parties, items, sos, invoices, transactions, jobcards] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { not: "RAW_MATERIAL" } }, orderBy: { code: "asc" } }),
    prisma.salesOrder.findMany({ where: { status: { in: ["CONFIRMED", "PROCESSING"] } }, include: { party: true } }),
    prisma.salesInvoice.findMany({ where: { status: { in: DISPATCHABLE_INVOICE_STATUSES } }, include: { party: true } }),
    prisma.jobworkTransaction.findMany({ where: { cancelledAt: null }, orderBy: { id: "desc" }, take: 100, include: { inwardParty: true, outwardParty: true, billToParty: true } }),
    prisma.jobcard.findMany({ where: { transactionId: { not: null }, status: { not: "CANCELLED" } }, orderBy: { id: "desc" }, take: 100, include: { transaction: { select: { id: true, number: true } }, inwardMovement: { select: { id: true, itemDescription: true, lotBatchNo: true } } } }),
  ]);
  return (
    <DocForm title="New Dispatch Challan" subtitle="Outward Party is independent from Bill To · linked dispatches use Transaction + Jobcard + Inward IDs and post stock OUT once"
      endpoint="/api/dispatch" successBase="/dispatch" back="/dispatch" taxMode="plain"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "transactionId", label: "Jobwork transaction", type: "select", hint: "Optional — pick when dispatching a jobwork (customer-material) job.", opts: [{ value: "", label: "— Not linked (direct sale) —" }, ...transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Outward ${transaction.outwardParty.name} · Bill To ${transaction.billToParty.name}` }))] },
        { key: "jobcardId", label: "Jobcard link", type: "select", hint: "Required when a jobwork transaction is selected.", opts: [{ value: "", label: "— Select linked Jobcard —" }, ...jobcards.map((jobcard) => ({ value: jobcard.id, label: `${jobcard.number} · ${jobcard.transaction?.number ?? ""} · Inward #${jobcard.inwardMovementId ?? jobcard.inwardMovement?.id ?? "-"} · ${jobcard.inwardMovement?.itemDescription ?? jobcard.itemDescription}` }))] },
        { key: "partyId", label: "Dispatch to party", type: "select", required: true, hint: "Where the goods physically go — can differ from the bill-to customer (e.g. jobwork material returns to its owner).", opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "salesOrderId", label: "Sales order (optional)", type: "select", opts: sos.map((s) => ({ value: s.id, label: `${s.number} · ${s.party.name}` })) },
        { key: "invoiceId", label: "Invoice", type: "select", hint: "Optional. Bill To may differ from the dispatch party only within the same jobwork transaction.",
          opts: invoices.map((i) => ({ value: i.id, label: `${i.number} · Bill To ${i.party.name} · ₹${Number(i.total)}${i.transactionId ? ` · Txn #${i.transactionId}` : ""}` })) },
        { key: "vehicleNo", label: "Vehicle no", type: "text", placeholder: "MH12 AB 1234" },
        { key: "driverName", label: "Driver name", type: "text", placeholder: "Ramesh Yadav" },
        { key: "driverPhone", label: "Driver phone", type: "text", placeholder: "98XX XXXXXX" },
        { key: "ewayBillNo", label: "E-way bill no", type: "text", placeholder: "from NIC portal" },
        { key: "notes", label: "Notes", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "itemId", label: "Item / Material ID", kind: "item" },
        { key: "qty", label: "Qty to dispatch", kind: "number" },
      ]}
      lineInit={{ itemId: "", qty: "" }}
    />
  );
}
