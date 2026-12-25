import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, LinkButton } from "@/components/ui";
import { VWO_INCLUDE, vendorWorkOrderWhereForUser } from "@/server/api/vendorFlow";
import { VendorWorkOrderCard } from "@/components/VendorWorkOrderCard";

export const dynamic = "force-dynamic";

export default async function VendorWorkOrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("vendor-work-orders");
  const id = posInt((await params).id);
  if (!id) notFound();
  const where = await vendorWorkOrderWhereForUser(user);
  const order = await prisma.vendorWorkOrder.findFirst({ where: { id, ...where }, include: VWO_INCLUDE });
  if (!order) notFound();
  const warehouses = await prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } });
  return <div className="space-y-5">
    <PageHeader title={`Vendor Work Order ${order.number}`} subtitle="Quantities and stock movements are posted by the server in scoped transactions" actions={<LinkButton href="/vendor-work-orders" label="Back to VWO list" variant="secondary" />} />
    <VendorWorkOrderCard order={order} mode="internal" role={user.role} warehouses={warehouses} />
  </div>;
}
