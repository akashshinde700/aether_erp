import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { effectiveKind, isNettable } from "@/lib/warehouseKindMeta";
import { PageHeader } from "@/components/ui";
import { ReservationForm, type ReservationFormData } from "../_components/ReservationForm";

export const dynamic = "force-dynamic";

export default async function NewStockReservationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("stock-reservations", "write");
  const sp = await searchParams;
  const one = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };

  const [items, warehouses, orders, projects] = await Promise.all([
    prisma.item.findMany({
      where: { isActive: true, type: { not: "SERVICE" } },
      orderBy: { code: "asc" },
      take: 5000,
      select: { id: true, code: true, name: true, uom: { select: { code: true } } },
    }),
    prisma.warehouse.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, kind: true } }),
    prisma.salesOrder.findMany({
      where: { status: { in: ["CONFIRMED", "PROCESSING"] } },
      orderBy: { id: "desc" },
      take: 500,
      select: { id: true, number: true, party: { select: { name: true } }, lines: { select: { itemId: true, qty: true, qtyDispatched: true } } },
    }),
    prisma.project.findMany({
      where: { status: { notIn: ["CANCELLED", "COMPLETED", "ON_HOLD"] }, closedAt: null },
      orderBy: { id: "desc" },
      take: 500,
      select: { id: true, code: true, name: true },
    }),
  ]);

  const data: ReservationFormData = {
    items: items.map((i) => ({ id: i.id, code: i.code, name: i.name, uom: i.uom?.code ?? null })),
    warehouses: warehouses.filter((w) => isNettable(effectiveKind(w))).map((w) => ({ id: w.id, code: w.code, name: w.name })),
    orders: orders.map((o) => ({
      id: o.id,
      number: o.number,
      party: o.party.name,
      lines: o.lines.map((l) => ({ itemId: l.itemId, open: Math.max(0, Number(l.qty) - Number(l.qtyDispatched)) })),
    })),
    projects,
  };
  const refTypeParam = one("refType");
  const refType = refTypeParam === "SALES_ORDER" || refTypeParam === "PROJECT" ? refTypeParam : "MANUAL";
  const itemId = posInt(one("itemId"));
  const refId = posInt(one("refId"));

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="Hold stock"
        subtitle="Reserve stock so that no other document can issue, transfer or dispatch it. Only what is available to promise can be held."
      />
      <ReservationForm
        data={data}
        initial={{
          itemId: itemId && data.items.some((i) => i.id === itemId) ? String(itemId) : "",
          refType,
          refId: refId ? String(refId) : "",
        }}
      />
    </div>
  );
}
