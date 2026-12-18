import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { PaymentAllocForm } from "@/components/PaymentAllocForm";
import { invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";

export const dynamic = "force-dynamic";

export default async function NewPaymentPage() {
  await requirePageAccess("payments", "write");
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
      total: Number(i.total), paid: Number(i.amountPaid), returned: Number(i.amountReturned),
    }));

  return (
    <div className="space-y-5">
      <PageHeader title="New Payment (Receipt)" subtitle="ERPNext-style payment entry — one receipt allocated across several invoices; each invoice's status updates independently" />
      <PaymentAllocForm invoices={open} parties={parties.map((p) => ({ id: p.id, name: p.name }))} />
    </div>
  );
}
