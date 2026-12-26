import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, LinkButton } from "@/components/ui";
import { VWO_INCLUDE, vendorWorkOrderWhereForUser } from "@/server/api/vendorFlow";
import { VendorWorkOrderCard } from "@/components/VendorWorkOrderCard";
import type { VendorSerialOption } from "@/components/VendorWorkOrderActions";

export const dynamic = "force-dynamic";

export default async function VendorWorkOrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("vendor-work-orders");
  const id = posInt((await params).id);
  if (!id) notFound();
  const where = await vendorWorkOrderWhereForUser(user);
  const order = await prisma.vendorWorkOrder.findFirst({ where: { id, ...where }, include: VWO_INCLUDE });
  if (!order) notFound();
  const warehouses = await prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } });
  // Serial-tracked lines still to issue: the units in stock in released lots, so the issue form can name
  // the serial numbers going to the vendor (the server checks them again, lot status and expiry included).
  const openItemIds = [...new Set(order.lines.filter((l) => l.itemId && Number(l.qtyOrdered) - Number(l.qtySent) > 0.0005).map((l) => l.itemId as number))];
  const serialItems = openItemIds.length ? await prisma.item.findMany({ where: { id: { in: openItemIds }, serialTracked: true }, select: { id: true } }) : [];
  const serialRows = serialItems.length ? await prisma.serialNumber.findMany({
    where: { itemId: { in: serialItems.map((i) => i.id) }, status: "IN_STOCK", warehouseId: { not: null }, lot: { is: { status: "RELEASED" } } },
    select: { id: true, serialNo: true, itemId: true, warehouseId: true, lot: { select: { lotNo: true } } },
    orderBy: [{ itemId: "asc" }, { serialNo: "asc" }],
    take: 2000,
  }) : [];
  const serialsByLine: Record<number, VendorSerialOption[]> = {};
  for (const line of order.lines) {
    if (!line.itemId || !serialItems.some((i) => i.id === line.itemId)) continue;
    serialsByLine[line.id] = serialRows.filter((s) => s.itemId === line.itemId).map((s) => ({ id: s.id, serialNo: s.serialNo, warehouseId: s.warehouseId as number, lotNo: s.lot?.lotNo ?? null }));
  }
  return <div className="space-y-5">
    <PageHeader title={`Vendor Work Order ${order.number}`} subtitle="Quantities and stock movements are posted by the server in scoped transactions" actions={<LinkButton href="/vendor-work-orders" label="Back to VWO list" variant="secondary" />} />
    <VendorWorkOrderCard order={order} mode="internal" role={user.role} warehouses={warehouses} serialsByLine={serialsByLine} />
  </div>;
}
