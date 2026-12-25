import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { getControls } from "@/lib/controls";
import { effectiveKind, WAREHOUSE_KIND_LABELS } from "@/lib/warehouseKind";
import { isAdjustReason } from "../_meta";
import { StockEntryForm } from "./StockEntryForm";

export const dynamic = "force-dynamic";

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export default async function NewStockEntryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("stock-entries", "write");
  const sp = await searchParams;
  const one = (k: string) => (Array.isArray(sp[k]) ? sp[k]?.[0] : sp[k]) ?? "";
  const [items, warehouses, sums, controls] = await Promise.all([
    prisma.item.findMany({
      where: { isActive: true, type: { not: "SERVICE" } },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, purchaseRate: true, uom: { select: { code: true } } },
    }),
    prisma.warehouse.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, kind: true } }),
    prisma.stockLedger.groupBy({ by: ["warehouseId", "itemId"], _sum: { qtyIn: true, qtyOut: true } }),
    getControls(),
  ]);
  const balances: Record<string, number> = {};
  for (const s of sums) {
    const qty = r3(Number(s._sum.qtyIn ?? 0) - Number(s._sum.qtyOut ?? 0));
    if (qty !== 0) balances[`${s.warehouseId}:${s.itemId}`] = qty;
  }
  const warehouseId = posInt(one("warehouseId"));
  const itemId = posInt(one("itemId"));
  const type = one("type") === "OPENING" ? "OPENING" : one("type") === "ADJUSTMENT" ? "ADJUSTMENT" : "";
  const reason = one("reasonCode").toUpperCase();
  return (
    <StockEntryForm
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, uom: i.uom?.code ?? null, purchaseRate: Number(i.purchaseRate ?? 0) }))}
      warehouses={warehouses.map((w) => {
        const kind = effectiveKind(w);
        return { id: w.id, code: w.code, name: w.name, kind, kindLabel: WAREHOUSE_KIND_LABELS[kind] };
      })}
      balances={balances}
      approvalOn={controls.requireStockEntryApproval}
      defaults={{
        warehouseId: warehouseId && warehouses.some((w) => w.id === warehouseId) ? String(warehouseId) : "",
        type,
        reasonCode: isAdjustReason(reason) ? reason : "",
        itemId: itemId && items.some((i) => i.id === itemId) ? String(itemId) : "",
      }}
    />
  );
}
