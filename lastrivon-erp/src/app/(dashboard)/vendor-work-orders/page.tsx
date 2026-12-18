import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { vendorWorkOrderWhereForUser } from "@/server/api/vendorFlow";

export const dynamic = "force-dynamic";

export default async function VendorWorkOrdersPage() {
  const user = await requirePageAccess("vendor-work-orders");
  const where = await vendorWorkOrderWhereForUser(user);
  const rows = await prisma.vendorWorkOrder.findMany({
    where, orderBy: { updatedAt: "desc" },
    include: { party: { select: { name: true } }, jobcard: { select: { number: true } }, department: { select: { name: true } }, lines: true, deliveries: { include: { lines: true } } },
  });
  const data = rows.map((order) => ({
    id: order.id, number: order.number, date: order.date, supplier: order.party.name,
    jobcard: order.jobcard?.number ?? "-", department: order.department?.name ?? "-", status: order.status,
    ordered: order.lines.reduce((sum, line) => sum + Number(line.qtyOrdered), 0),
    sent: order.lines.reduce((sum, line) => sum + Number(line.qtySent), 0),
    accepted: order.lines.reduce((sum, line) => sum + Number(line.qtyReceived), 0),
    rejected: order.lines.reduce((sum, line) => sum + Number(line.qtyRejected), 0),
    deliveries: order.deliveries.filter((delivery) => delivery.direction === "FROM_VENDOR" && delivery.status !== "CANCELLED").length,
  }));
  return <div>
    <PageHeader title="Vendor Work Orders" subtitle="Partial material issue → vendor delivery → line-wise GRN/QC → rejection disposition" actions={<LinkButton href="/vendor-work-orders/new" label="New Vendor Work Order" />} />
    <DataTable rows={data} searchKeys={["number", "supplier", "jobcard", "department"]} rowHrefPattern="/vendor-work-orders/" columns={[
      { key: "number", label: "VWO", type: "docnum" }, { key: "date", label: "Date", type: "date" },
      { key: "supplier", label: "Supplier" }, { key: "jobcard", label: "Jobcard" }, { key: "department", label: "Department" },
      { key: "ordered", label: "Ordered", type: "qty" }, { key: "sent", label: "Sent", type: "qty" },
      { key: "accepted", label: "Accepted", type: "qty" }, { key: "rejected", label: "Rejected", type: "qty" },
      { key: "deliveries", label: "Deliveries" }, { key: "status", label: "Status", type: "status" },
    ]} />
  </div>;
}
