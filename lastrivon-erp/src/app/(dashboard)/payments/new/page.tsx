import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { manualNumberAllowed } from "@/lib/numbering";
import { can } from "@/lib/permissions";
import { LinkButton, PageHeader } from "@/components/ui";
import { PaymentAllocForm } from "@/components/PaymentAllocForm";
import { invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";
import { OPEN_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";
import { fmtDate } from "@/lib/format";
import { listLedgers } from "@/server/api/ledgers";
import { invoicesForPartyFirst, paramId, pickPrefillParty } from "@/components/party/prefill";
import { InvoiceReceiptForm } from "./InvoiceReceiptForm";
import { invoiceReceiptPrefill } from "./receiptPrefill";
import { PayBillsForm, type OpenBill } from "./PayBillsForm";

export const dynamic = "force-dynamic";

/**
 * New customer receipt allocated across open invoices. `?partyId=` (Party 360 "Receive payment")
 * opens it on that active customer. The page records receipts only (no direction field), so a
 * supplier-only party is ignored like any other party the page does not offer.
 * `?invoiceId=` (round 3 · B9b, the invoice page's "Receive payment") receives against that one
 * invoice, the amount defaulting to its outstanding balance; an invoice that cannot take a receipt
 * says why and falls back to this page on its customer.
 * Round 6: `?direction=PAYMENT` pays a supplier across several open bills (`&partyId=` preselects the
 * supplier); every receipt / payment names its bank or cash ledger.
 */
export default async function NewPaymentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("payments", "write");
  const sp = await searchParams;
  const [ledgers, allowTypedNumber] = await Promise.all([listLedgers(), manualNumberAllowed("PAY", user.role)]);
  if (String(sp.direction ?? "").toUpperCase() === "PAYMENT") return payBills(sp, ledgers, allowTypedNumber);
  const invoiceId = paramId(sp.invoiceId);
  const receipt = invoiceId ? await invoiceReceiptPrefill(prisma, invoiceId) : null;
  if (receipt?.ok) {
    return (
      <div className="space-y-5">
        <PageHeader
          title="New Payment (Receipt)"
          subtitle={`Against ${receipt.invoice.number} · ${receipt.invoice.partyName} — the amount defaults to what is outstanding`}
        />
        <InvoiceReceiptForm invoice={receipt.invoice} ledgers={ledgers} />
      </div>
    );
  }
  const receiptNotice = receipt && !receipt.ok ? receipt : null;
  const [parties, invoices] = await Promise.all([
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" } }),
    prisma.salesInvoice.findMany({
      where: { status: { in: OPEN_INVOICE_STATUSES } },
      include: { party: true },
      orderBy: { id: "asc" },
    }),
  ]);
  const open = invoices
    .filter((i) => invoiceOutstanding(i) > 0.01)
    .map((i) => ({
      id: i.id, number: i.number, party: i.party.name, partyId: i.partyId,
      total: Number(i.total), paid: Number(i.amountPaid), returned: Number(i.amountReturned), credited: Number(i.amountCredited),
    }));
  const party = pickPrefillParty(sp.partyId ?? (receiptNotice?.partyId ? String(receiptNotice.partyId) : undefined), parties, "customer");
  // The form opens on the customer of the first open invoice, so the prefilled customer's invoices go first.
  const ordered = invoicesForPartyFirst(open, party?.id);
  const header = (
    <>
      <PageHeader title="New Payment (Receipt)" subtitle="ERPNext-style payment entry — one receipt allocated across several invoices; each invoice's status updates independently"
        actions={<LinkButton href="/payments/new?direction=PAYMENT" label="Pay supplier bills instead" variant="secondary" />} />
      {receiptNotice && (
        <p role="status" className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
          {receiptNotice.reason}
          {receiptNotice.invoiceId && (
            <> <Link href={`/invoices/${receiptNotice.invoiceId}`} className="font-medium text-indigo-700 hover:underline">Open the invoice</Link></>
          )}
        </p>
      )}
    </>
  );

  if (party && ordered[0]?.partyId !== party.id) {
    // Nothing to allocate for this customer: say so instead of opening the form on someone else.
    return (
      <div className="space-y-5">
        {header}
        <div className="rounded-xl bg-white p-8 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-800">{party.name} has no outstanding invoices</p>
          <p className="mt-1 text-sm text-slate-500">A receipt here is allocated against open invoices, so there is nothing to receive from this customer right now.</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {can(user.role, "parties", "read") && <LinkButton href={`/parties/${party.id}`} label={`Back to ${party.name}`} variant="secondary" />}
            <LinkButton href="/payments/new" label="Receive from another customer" variant="secondary" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {header}
      <PaymentAllocForm key={party?.id ?? "all"} invoices={ordered} parties={parties.map((p) => ({ id: p.id, name: p.name }))} ledgers={ledgers} allowTypedNumber={allowTypedNumber} />
    </div>
  );
}

/** `?direction=PAYMENT`: one supplier payment allocated across the supplier's open bills. */
async function payBills(sp: Record<string, string | string[] | undefined>, ledgers: Awaited<ReturnType<typeof listLedgers>>, allowTypedNumber: boolean) {
  const [suppliers, bills] = await Promise.all([
    prisma.party.findMany({ where: { type: { in: ["SUPPLIER", "BOTH"] }, isActive: true }, orderBy: { name: "asc" } }),
    prisma.vendorBill.findMany({ where: { status: { in: OPEN_VENDOR_BILL_STATUSES } }, orderBy: [{ dueDate: "asc" }, { id: "asc" }] }),
  ]);
  const open: OpenBill[] = bills
    .map((b) => ({
      id: b.id, number: b.number, partyId: b.partyId, date: fmtDate(b.date), dueDate: b.dueDate ? fmtDate(b.dueDate) : null,
      supplierInvoiceNo: b.supplierInvoiceNo, total: Number(b.total), paid: Number(b.amountPaid), tds: Number(b.tdsAmount),
      returned: Number(b.amountReturned), outstanding: vendorBillOutstanding(b),
    }))
    .filter((b) => b.outstanding > 0.01);
  const party = pickPrefillParty(sp.partyId, suppliers, "supplier");
  const withBills = new Set(open.map((b) => b.partyId));
  // Suppliers with open bills first; the prefilled one is always offered.
  const offered = suppliers.filter((s) => withBills.has(s.id) || s.id === party?.id);
  return (
    <div className="space-y-5">
      <PageHeader title="New Payment (Pay supplier bills)" subtitle="One payment to a supplier allocated across several open bills; an amount above the allocations becomes a supplier advance"
        actions={<LinkButton href="/payments/new" label="Receive from customers instead" variant="secondary" />} />
      {offered.length === 0 ? (
        <div className="rounded-xl bg-white p-8 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-800">No supplier has an open bill</p>
          <p className="mt-1 text-sm text-slate-500">Post a vendor bill first, or record a supplier advance from Party advances.</p>
        </div>
      ) : (
        <PayBillsForm key={party?.id ?? "all"} suppliers={offered.map((s) => ({ id: s.id, name: s.name }))} bills={open} ledgers={ledgers}
          initialPartyId={party?.id ?? null} allowTypedNumber={allowTypedNumber} />
      )}
    </div>
  );
}
