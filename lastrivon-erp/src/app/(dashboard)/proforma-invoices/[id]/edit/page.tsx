import Link from "next/link";
import { notFound } from "next/navigation";
import { TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { Card, PageHeader } from "@/components/ui";
import { ProformaForm } from "@/components/proforma/ProformaForm";
import { actionBlocker, isoDay } from "@/components/proforma/meta";
import { advanceModeOf, toLineValues, type ProformaFormValues } from "@/components/proforma/formTypes";
import { loadProforma } from "@/server/api/proforma";
import { loadProformaFormData } from "../../_data";

export const dynamic = "force-dynamic";

const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export default async function EditProformaInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("proforma-invoices", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const pi = await loadProforma(recordId);
  if (!pi) notFound();

  const blocker = actionBlocker("edit", { status: pi.status, validUntil: pi.validUntil, invoiceId: pi.invoiceId }, todayISO());
  if (blocker) {
    return (
      <div>
        <PageHeader title={`Edit proforma ${pi.number}`} />
        <Card>
          <p className="flex items-start gap-2 text-sm text-slate-700">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" /> {blocker}.
          </p>
          <div className="mt-3 flex gap-3 text-sm">
            <Link href={`/proforma-invoices/${pi.id}`} className="font-medium text-indigo-700 hover:underline">Back to the proforma</Link>
            <Link href={`/proforma-invoices/new?copyFrom=${pi.id}`} className="font-medium text-indigo-700 hover:underline">Copy it into a new proforma</Link>
          </div>
        </Card>
      </div>
    );
  }

  const data = await loadProformaFormData({
    keepPartyId: pi.partyId,
    keepItemIds: pi.lines.map((l) => l.itemId).filter((x): x is number => Boolean(x)),
  });
  const pct = pi.advanceRequestedPct === null ? null : Number(pi.advanceRequestedPct);
  const amount = pi.advanceRequestedAmount === null ? null : Number(pi.advanceRequestedAmount);
  const values: ProformaFormValues = {
    partyId: String(pi.partyId),
    date: isoDay(pi.date),
    validUntil: isoDay(pi.validUntil),
    customerRef: pi.customerRef ?? "",
    placeOfSupplyStateCode: s(pi.placeOfSupplyStateCode),
    advanceMode: advanceModeOf(pct, amount),
    advanceRequestedPct: s(pct),
    advanceRequestedAmount: pct === null ? s(amount) : "",
    roundToRupee: Number(pi.roundOff) !== 0 || Number.isInteger(Number(pi.total)),
    paymentInstructions: pi.paymentInstructions ?? "",
    terms: pi.terms ?? "",
    notes: pi.notes ?? "",
    quotationId: s(pi.quotationId),
    salesOrderId: s(pi.salesOrderId),
    dealId: s(pi.dealId),
    lines: pi.lines.map((l, i) => toLineValues({
      itemId: l.itemId, description: l.description, hsnCode: l.hsnCode, qty: Number(l.qty), uom: l.uom,
      rate: Number(l.rate), discountPct: Number(l.discountPct), gstRate: Number(l.gstRate),
    }, i)),
  };

  // Same rules as updateProforma: advances are booked to this customer, and a sent proforma is the customer’s document.
  const partyLocked = pi.advances.length
    ? "Advances are recorded against this proforma for this customer — the customer cannot be changed (copy it into a new proforma for another customer)."
    : pi.status !== "DRAFT"
      ? "Already sent to the customer — the customer cannot be changed (copy it into a new proforma for another customer)."
      : null;

  return (
    <div>
      <PageHeader
        title={`Edit proforma ${pi.number}`}
        subtitle={pi.status === "SENT"
          ? "This proforma was already sent — tell the customer about the changes (print it again after saving)."
          : "Draft — change anything before sending it to the customer."}
      />
      <ProformaForm
        mode="edit"
        proformaId={pi.id}
        status={pi.status}
        initial={values}
        parties={data.parties}
        items={data.items}
        companyState={data.companyState}
        partyLocked={partyLocked}
        sources={{
          quotation: pi.quotation ? { id: pi.quotation.id, number: pi.quotation.number } : null,
          salesOrder: pi.salesOrder ? { id: pi.salesOrder.id, number: pi.salesOrder.number } : null,
          deal: pi.deal ? { id: pi.deal.id, number: pi.deal.number, name: pi.deal.name } : null,
        }}
      />
    </div>
  );
}
