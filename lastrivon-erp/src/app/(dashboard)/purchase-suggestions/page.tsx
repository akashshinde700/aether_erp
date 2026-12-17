import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { can } from "@/lib/permissions";
import { PageHeader } from "@/components/ui";
import { stockByItem } from "@/lib/stock";
import { SuggestionsTable, SuggestionRow } from "./SuggestionsTable";

export const dynamic = "force-dynamic";

/** UTech PurchaseSuggestionsPage parity: every stocked item at or below its
 *  min-stock level, with the last purchase rate and vendor, ready to raise
 *  one draft PO per vendor. */
export default async function PurchaseSuggestionsPage() {
  const me = await getSessionUser();
  if (!me) redirect("/login");
  if (!can(me.role, "purchase-orders", "read")) {
    return (
      <div>
        <PageHeader title="Purchase Suggestions" />
        <p className="rounded-xl bg-white p-6 text-sm text-slate-500 ring-1 ring-slate-200">Your role ({me.role}) cannot read purchasing.</p>
      </div>
    );
  }
  const [items, stock, lastLines] = await Promise.all([
    prisma.item.findMany({
      where: { isActive: true, type: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] } },
      include: { uom: true },
      orderBy: { code: "asc" },
    }),
    stockByItem(),
    prisma.purchaseOrderLine.findMany({
      where: { po: { status: { not: "CANCELLED" } } },
      include: { po: { include: { party: true } } },
      orderBy: [{ po: { date: "desc" } }, { id: "desc" }],
    }),
  ]);
  const lastByItem = new Map<number, any>();
  for (const l of lastLines) if (!lastByItem.has(l.itemId)) lastByItem.set(l.itemId, l);

  const rows: SuggestionRow[] = items
    .filter((i) => Number(i.minStock ?? 0) > 0 && (stock[i.id] ?? 0) <= Number(i.minStock) + 0.001)
    .map((i) => {
      const last = lastByItem.get(i.id);
      const stockQty = stock[i.id] ?? 0;
      return {
        itemId: i.id,
        code: i.code,
        name: i.name,
        uom: i.uom?.code ?? "-",
        stock: stockQty,
        minStock: Number(i.minStock),
        suggestedQty: Math.round(Math.max(Number(i.minStock) * 2 - stockQty, 1) * 1000) / 1000,
        lastRate: last ? Number(last.rate) : null,
        vendorId: last?.po?.partyId ?? null,
        vendorName: last?.po?.party?.name ?? null,
        lastPoNo: last?.po?.number ?? null,
      };
    });
  const canWrite = can(me.role, "purchase-orders", "write");

  return (
    <div>
      <PageHeader title="Purchase Suggestions" subtitle="Items at or below their minimum stock, with the last purchase rate and vendor — tick and raise one draft PO per vendor" />
      <SuggestionsTable rows={rows} canWrite={canWrite} />
    </div>
  );
}
