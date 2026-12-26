import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { DocForm } from "@/components/DocForm";
import { DISCOUNT_COL, chargeFields, discountField, pricingParties, shipToField, supplyFields, termsField, typedNumberField } from "@/components/salesDocFields";
import { manualNumberAllowed } from "@/lib/numbering";
import { lineAmount } from "@/lib/salesPricing";
import { isInvoiceableSalesOrder, remainingInvoiceLines } from "@/lib/invoicePrefill";
import { paramId, pickPrefillParty } from "@/components/party/prefill";
import { InvoiceFromDispatch } from "./FromDispatch";

export const dynamic = "force-dynamic";

/**
 * New sales invoice. `?dispatchId=` (round 3 · B9b) bills what a dispatched challan has left to
 * bill, line by line; `?salesOrderId=` prefills the un-invoiced balance of a confirmed order;
 * otherwise `?partyId=` (Party 360) preselects an active customer.
 */
export default async function NewInvoicePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("invoices", "write");
  const allowTypedNumber = await manualNumberAllowed("INV", user.role);
  const sp = await searchParams;
  const dispatchId = paramId(sp.dispatchId);
  if (dispatchId) return <InvoiceFromDispatch dispatchId={dispatchId} />;
  const salesOrderId = paramId(sp.salesOrderId);
  const [parties, items, transactions, jobcards, so, salespeople, company] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ where: { type: { not: "RAW_MATERIAL" } }, orderBy: { code: "asc" } }),
    prisma.jobworkTransaction.findMany({ where: { cancelledAt: null }, orderBy: { id: "desc" }, take: 100, include: { inwardParty: true, outwardParty: true, billToParty: true, originalBillToParty: true } }),
    prisma.jobcard.findMany({ where: { transactionId: { not: null }, status: { not: "CANCELLED" } }, orderBy: { id: "desc" }, take: 100, include: { transaction: { select: { id: true, number: true, billToPartyId: true } }, inwardMovement: { select: { id: true, itemDescription: true, lotBatchNo: true } } } }),
    // "Create invoice from sales order" automation: prefill party, notes and every line.
    salesOrderId
      ? prisma.salesOrder.findUnique({ where: { id: salesOrderId }, include: { party: true, lines: true } })
      : Promise.resolve(null),
    prisma.user.findMany({ where: { isActive: true, role: { not: "VENDOR" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    // Round 6: default invoice terms and the company's GST state (CGST+SGST vs IGST preview).
    prisma.company.findFirst({ select: { stateCode: true, invoiceTerms: true } }),
  ]);
  // Mirror the invoice API: DRAFT / CANCELLED orders cannot be invoiced.
  const fromSo = so && isInvoiceableSalesOrder(so.status) ? so : null;
  const priorInvoiceLines = fromSo
    ? await prisma.salesInvoiceLine.findMany({
      where: { invoice: { salesOrderId: fromSo.id, status: { not: "CANCELLED" } } },
      select: { itemId: true, qty: true },
    })
    : [];
  // Round 6: the order's earlier invoices decide the discount share left and whether freight is still to bill.
  const priorInvoices = fromSo
    ? await prisma.salesInvoice.findMany({ where: { salesOrderId: fromSo.id, status: { not: "CANCELLED" } }, select: { discount: true } })
    : [];
  // Prefill only what is still unbilled on the order: ordered − already invoiced; fully billed lines are dropped.
  // A short-closed order (round 3 · B5) delivers nothing more: it is billed only for what was dispatched.
  const closed = Boolean(fromSo?.closedAt);
  const prefillLines = fromSo
    ? remainingInvoiceLines(
      fromSo.lines.map((l) => ({
        itemId: l.itemId, description: l.description,
        qty: closed ? Number(l.qtyDispatched) : Number(l.qty), rate: Number(l.rate ?? 0),
        discountPct: Number(l.discountPct),
      })),
      priorInvoiceLines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })),
    )
    : [];
  const soNotice = so && !fromSo
    ? `${so.number} is ${so.status} — confirm the sales order before invoicing it`
    : fromSo && prefillLines.length === 0
      ? closed
        ? `${fromSo.number} was closed and everything dispatched is already invoiced — nothing left to bill`
        : `${fromSo.number} is already fully invoiced — nothing left to bill`
      : null;
  // Round 3 · B5: the order's customer PO and salesperson carry onto the invoice (both editable). A
  // salesperson who is no longer active is left blank here; the server still carries the order's.
  const activeSalesperson = fromSo?.salespersonId && salespeople.some((u) => u.id === fromSo.salespersonId) ? fromSo.salespersonId : "";
  // Round 6: this invoice's share of the order's header discount (by goods value, capped at what is
  // left); the order's freight and packing ride on its first invoice only; the ship-to carries over.
  const soPricing = (() => {
    if (!fromSo || !prefillLines.length) return null;
    const orderGoods = fromSo.lines.reduce((s, l) => s + Number(l.amount), 0);
    const billed = prefillLines.reduce((s, l) => s + lineAmount(l.qty, l.rate, l.discountPct ?? 0), 0);
    const left = Math.max(0, Number(fromSo.discount) - priorInvoices.reduce((s, i) => s + Number(i.discount), 0));
    const discount = orderGoods > 0 && Number(fromSo.discount) > 0
      ? Math.round(Math.min(left, (Number(fromSo.discount) * billed) / orderGoods) * 100) / 100
      : 0;
    const first = priorInvoices.length === 0;
    return {
      discount: discount || "",
      freight: first && Number(fromSo.freight) ? Number(fromSo.freight) : "",
      packing: first && Number(fromSo.packing) ? Number(fromSo.packing) : "",
      freightGstRate: Number(fromSo.freightGstRate), packingGstRate: Number(fromSo.packingGstRate),
      shipToAddressId: fromSo.shipToAddressId ?? "",
    };
  })();
  const fromSoDefaults = fromSo && prefillLines.length
    ? {
      partyId: fromSo.partyId, salesOrderId: fromSo.id, notes: `Against ${fromSo.number}`,
      customerPoNo: fromSo.customerPoNo ?? "", salespersonId: activeSalesperson,
      ...soPricing,
    }
    : null;
  // The sales-order prefill wins; a plain ?partyId= only preselects the customer.
  const party = fromSoDefaults ? null : pickPrefillParty(sp.partyId, parties, "customer");
  return (
    <DocForm
      key={`${fromSo?.id ?? ""}:${party?.id ?? ""}`}
      title="New Sales Invoice" subtitle={soNotice ?? (fromSo
        ? closed
          ? `Pre-filled from ${fromSo.number}, which was closed: only the dispatched but un-invoiced quantity can still be billed`
          : `Pre-filled from ${fromSo.number} with the un-invoiced balance — review quantities and issue when ready`
        : undefined) ?? "Bill To is independent from Inward and Outward · linked invoices use the latest confirmed Bill To Party and its state/GSTIN · Issue posts the existing balanced GL journal"}
      endpoint="/api/invoices" successBase="/invoices"
      back={fromSo ? `/sales-orders/${fromSo.id}` : party && can(user.role, "parties", "read") ? `/parties/${party.id}` : "/invoices"}
      parties={pricingParties(parties)}
      companyState={company?.stateCode ?? 27}
      pricing={{ roundOff: true, creditOverride: true }}
      items={items.map((i) => ({
        id: i.id, code: i.code, name: i.name,
        saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate),
      }))}
      taxMode="gst"
      defaults={fromSoDefaults ?? (party ? { partyId: party.id } : undefined)}
      defaultLines={fromSo && prefillLines.length ? prefillLines : undefined}
      headers={[
        ...(allowTypedNumber ? [typedNumberField("Invoice number")] : []),
        { key: "transactionId", label: "Jobwork transaction", type: "select", hint: "Optional — pick when billing a jobwork (customer-material) job. Links invoice, jobcard and inward row together.", opts: [{ value: "", label: "— Not linked (direct sale) —" }, ...transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Bill To ${transaction.billToParty.name} · Outward ${transaction.outwardParty.name}` }))] },
        { key: "jobcardId", label: "Jobcard link", type: "select", hint: "Required when a jobwork transaction is selected.", opts: [{ value: "", label: "— Select linked Jobcard —" }, ...jobcards.map((jobcard) => ({ value: jobcard.id, label: `${jobcard.number} · ${jobcard.transaction?.number ?? ""} · Inward #${jobcard.inwardMovementId ?? jobcard.inwardMovement?.id ?? "-"} · ${jobcard.inwardMovement?.itemDescription ?? jobcard.itemDescription}` }))] },
        { key: "partyId", label: "Customer (bill to)", type: "select", required: true, hint: "The party named on the invoice. GST is computed from this party's state.", opts: parties.map((p) => ({ value: p.id, label: `${p.name}${p.gstin ? ` · ${p.gstin}` : ""}${p.city ? ` · ${p.city}` : ""}` })) },
        { key: "date", label: "Invoice date", type: "date", required: true },
        { key: "dueDate", label: "Due date", type: "date" },
        { key: "customerPoNo", label: "Customer PO no.", type: "text", hint: "Blank = the sales order's customer PO" },
        {
          key: "salespersonId", label: "Salesperson", type: "select",
          hint: "Blank = the sales order's, else the customer's salesperson",
          opts: [{ value: "", label: "— From order / customer —" }, ...salespeople.map((u) => ({ value: u.id, label: u.name }))],
        },
        shipToField(),
        ...supplyFields(),
        discountField(fromSo ? "Blank = the order's discount share" : undefined),
        ...chargeFields(),
        { key: "notes", label: "Notes", type: "textarea", wide: true },
        termsField(company?.invoiceTerms),
      ]}
      lineCols={[
        { key: "itemId", label: "Item / Material ID", kind: "item" },
        { key: "description", label: "Description", kind: "text" },
        { key: "qty", label: "Qty", kind: "number" },
        { key: "rate", label: "Rate", kind: "number" },
        DISCOUNT_COL,
      ]}
      lineInit={{ itemId: "", description: "", qty: "", rate: "", discountPct: "" }}
    />
  );
}
