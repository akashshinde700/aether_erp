import { prisma } from "@/lib/db";
import { stockByItem } from "@/lib/stock";
import type { ReqItemOpt, ReqVendorOpt } from "@/components/requisition/RequisitionForm";

/** Masters for the requisition form: items with live stock, suppliers and departments. */
export async function loadRequisitionFormData(keep: { itemIds?: number[]; vendorIds?: number[]; departmentId?: number | null } = {}) {
  const keepItems = keep.itemIds ?? [];
  const keepVendors = keep.vendorIds ?? [];
  const [items, vendors, departments, stock] = await Promise.all([
    prisma.item.findMany({
      where: keepItems.length ? { OR: [{ isActive: true }, { id: { in: keepItems } }] } : { isActive: true },
      orderBy: { code: "asc" },
      include: { uom: { select: { code: true } } },
    }),
    prisma.party.findMany({
      where: {
        type: { not: "CUSTOMER" },
        ...(keepVendors.length ? { OR: [{ isActive: true }, { id: { in: keepVendors } }] } : { isActive: true }),
      },
      orderBy: { name: "asc" },
      select: { id: true, code: true, name: true, city: true },
    }),
    prisma.department.findMany({
      where: keep.departmentId ? { OR: [{ isActive: true }, { id: keep.departmentId }] } : { isActive: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    stockByItem(),
  ]);
  const itemOpts: ReqItemOpt[] = items.map((i) => ({
    id: i.id, code: i.code, name: i.name, uom: i.uom?.code ?? null, type: i.type,
    stock: stock[i.id] ?? 0,
    minStock: Number(i.minStock ?? 0),
    reorderQty: i.reorderQty !== null && i.reorderQty !== undefined ? Number(i.reorderQty) : null,
    rate: Number(i.purchaseRate ?? 0) || Number(i.standardCost ?? 0) || 0,
    preferredVendorId: i.preferredVendorId ?? null,
  }));
  const vendorOpts: ReqVendorOpt[] = vendors.map((v) => ({ id: v.id, code: v.code, name: v.name, city: v.city }));
  return { items: itemOpts, vendors: vendorOpts, departments };
}
