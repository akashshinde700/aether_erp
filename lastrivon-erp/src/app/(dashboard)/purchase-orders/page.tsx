import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PurchaseOrdersPage() {
  const user = await requirePageAccess("purchase-orders");
  const rows = await prisma.purchaseOrder.findMany({ orderBy: { id: "desc" }, include: { party: true } });
  // Round 6: who raised each order (createdById has no relation, so one lookup for the page).
  const makerIds = [...new Set(rows.map((o) => o.createdById).filter((v): v is number => typeof v === "number"))];
  const makers = makerIds.length ? await prisma.user.findMany({ where: { id: { in: makerIds } }, select: { id: true, name: true } }) : [];
  const makerName = new Map(makers.map((u) => [u.id, u.name]));
  const data = rows.map((o) => ({
    id: o.id,
    number: o.number,
    date: o.date,
    expectedDate: o.expectedDate,
    party: o.party.name,
    createdBy: o.createdById ? makerName.get(o.createdById) ?? `User #${o.createdById}` : "",
    total: Number(o.total),
    status: o.status,
    print: <Link href={`/purchase-orders/${o.id}/print`} className="text-xs font-medium text-indigo-700 hover:underline" aria-label={`Print ${o.number}`}>Print</Link>,
    printLabel: "Print",
  }));
  return (
    <div>
      <PageHeader title="Purchase Orders" subtitle="Draft → submit → approval → receipts; a PO alone never moves stock"
        actions={can(user.role, "purchase-orders", "write") ? <LinkButton href="/purchase-orders/new" label="New Purchase Order" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "party", "createdBy"]} rowHrefPattern="/purchase-orders/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "expectedDate", label: "Expected", type: "date" },          { key: "party", label: "Supplier" },
          { key: "createdBy", label: "Created by" },
          { key: "total", label: "Total (incl GST)", type: "money" },          { key: "status", label: "Status", type: "status" },
          { key: "print", label: "Print", exportKey: "printLabel" },
        ]} />
    </div>
  );
}
