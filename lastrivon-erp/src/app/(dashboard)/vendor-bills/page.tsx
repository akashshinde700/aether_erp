import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { vendorBillOutstanding } from "@/lib/vendorBill";

export const dynamic = "force-dynamic";

export default async function VendorBillsPage() {
  const user = await requirePageAccess("vendor-bills");
  const rows = await prisma.vendorBill.findMany({ orderBy: { id: "desc" }, include: { party: true } });
  const data = rows.map((v) => ({
    id: v.id, number: v.number, date: v.date,
    party: v.party.name, status: v.status,
    total: Number(v.total), returned: Number(v.amountReturned), outstanding: vendorBillOutstanding(v),
    dueDate: v.dueDate,
  }));
  return (
    <div>
      <PageHeader title="Vendor Bills"
        subtitle="Purchase invoices from suppliers — payments and processed returns reduce the payable"
        actions={can(user.role, "vendor-bills", "write") ? <LinkButton href="/vendor-bills/new" label="New Vendor Bill" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "party"]} rowHrefPattern="/vendor-bills/" exportName="vendor-bills"
        columns={[
          { key: "number", label: "Bill No.", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "party", label: "Supplier", type: "strong" },
          { key: "total", label: "Total", type: "money" },
          { key: "returned", label: "Returns", type: "money" },
          { key: "outstanding", label: "Net outstanding", type: "money" },
          { key: "dueDate", label: "Due", type: "date" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
