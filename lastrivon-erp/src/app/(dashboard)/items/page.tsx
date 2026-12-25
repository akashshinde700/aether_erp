import Link from "next/link";
import { Plus } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { stockByItem } from "@/lib/stock";
import { ItemTable, type ItemListRow, type ItemTableFilters } from "@/components/item/ItemTable";

export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const TYPES = ["RAW_MATERIAL", "SEMI_FINISHED", "FINISHED", "CONSUMABLE", "SERVICE"];

export default async function ItemsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePageAccess("items");
  const sp = await searchParams;
  const [items, stock, bomCounts, openHsn] = await Promise.all([
    prisma.item.findMany({
      orderBy: { code: "asc" },
      include: { uom: { select: { code: true } }, category: { select: { name: true } }, preferredVendor: { select: { name: true } } },
    }),
    stockByItem(),
    prisma.bom.groupBy({ by: ["finishedItemId"], _count: { _all: true } }),
    // SUBMITTED = an HSN has been proposed and waits for an approver (missing HSN shows on its own).
    prisma.hsnTask.findMany({ where: { status: "SUBMITTED" }, select: { itemId: true } }),
  ]);
  const boms = new Map(bomCounts.map((b) => [b.finishedItemId, b._count._all]));
  const pendingHsn = new Set(openHsn.map((t) => t.itemId));

  const rows: ItemListRow[] = items.map((i) => ({
    id: i.id, code: i.code, name: i.name, type: i.type, category: i.category?.name ?? "", uom: i.uom?.code ?? "",
    metal: i.metal ?? "", size: i.size ?? "", shape: i.shape ?? "", partNo: i.partNo ?? "", drawingNo: i.drawingNo ?? "",
    brand: i.brand ?? "", barcode: i.barcode ?? "", description: i.description ?? "", hsnCode: i.hsnCode ?? "",
    hsnPending: pendingHsn.has(i.id), gstRate: Number(i.gstRate ?? 0),
    purchaseRate: i.purchaseRate != null ? Number(i.purchaseRate) : null, saleRate: i.saleRate != null ? Number(i.saleRate) : null,
    stock: stock[i.id] ?? 0, minStock: Number(i.minStock ?? 0), reorderQty: i.reorderQty != null ? Number(i.reorderQty) : null,
    rack: i.rack ?? "", vendor: i.preferredVendor?.name ?? "", boms: boms.get(i.id) ?? 0, isActive: i.isActive,
  }));
  const distinct = (vals: string[]) => [...new Set(vals.filter(Boolean))].sort((a, b) => a.localeCompare(b, "en-IN", { numeric: true }));
  const typeParam = one(sp.type).toUpperCase();
  const status = one(sp.status);
  const initial: ItemTableFilters = {
    type: TYPES.includes(typeParam) ? typeParam : "",
    q: one(sp.q).slice(0, 100),
    category: one(sp.category),
    metal: one(sp.metal),
    stock: ["low", "out", "ok", "nohsn"].includes(one(sp.stock)) ? one(sp.stock) : "",
    status: status === "inactive" || status === "all" ? status : "active",
  };
  const canWrite = can(user.role, "items", "write");

  return (
    <div>
      <PageHeader title="Items" subtitle="Item master — search by code, name, part / drawing no., HSN, metal or size"
        actions={canWrite ? (
          <Link href={initial.type ? `/items/new?type=${initial.type}` : "/items/new"} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">
            <Plus className="h-4 w-4" />New Item
          </Link>
        ) : undefined} />
      <ItemTable
        rows={rows}
        canWrite={canWrite}
        canBom={can(user.role, "boms", "write")}
        categories={distinct(rows.map((r) => r.category))}
        metals={distinct(rows.map((r) => r.metal))}
        initial={initial}
      />
    </div>
  );
}
