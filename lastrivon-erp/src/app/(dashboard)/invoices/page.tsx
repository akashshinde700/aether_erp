import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { effectiveInvoiceStatus, invoiceOutstanding } from "@/lib/invoice";
import { irnStatusLabel } from "@/server/api/invoiceCompliance";

export const dynamic = "force-dynamic";

export default async function InvoicesPage() {
  const user = await requirePageAccess("invoices");
  const rows = await prisma.salesInvoice.findMany({ orderBy: { id: "desc" }, include: { party: true } });
  const data = rows.map((i) => ({
    id: i.id, number: i.number, date: i.date, dueDate: i.dueDate, party: i.party.name,
    total: Number(i.total), paid: Number(i.amountPaid), returned: Number(i.amountReturned), status: effectiveInvoiceStatus(i),
    due: invoiceOutstanding(i),
    irn: irnStatusLabel(i),
  }));
  return (
    <div>
      <PageHeader title="Sales Invoices" subtitle="GST invoices with CGST/SGST or IGST split by party state"
        actions={can(user.role, "invoices", "write") ? <LinkButton href="/invoices/new" label="New Invoice" /> : undefined} />
      <DataTable
        rows={data} searchKeys={["number", "party"]} rowHrefPattern="/invoices/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "dueDate", label: "Due", type: "date" },          { key: "party", label: "Customer" },
          { key: "total", label: "Total", type: "money" },          { key: "paid", label: "Paid", type: "money" },
          { key: "returned", label: "Returned", type: "money" },          { key: "due", label: "Balance", type: "money" },
          { key: "status", label: "Status", type: "status" },
          { key: "irn", label: "IRN" },
        ]}
      />
    </div>
  );
}
