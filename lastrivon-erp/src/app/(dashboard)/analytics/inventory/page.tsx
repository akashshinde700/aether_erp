import { prisma } from "@/lib/db";
import { PageHeader, Card } from "@/components/ui";
import { BarChart, StatTile } from "@/components/charts";
import { DataTable } from "@/components/DataTable";
import { fmtMoney } from "@/lib/format";
import { stockByItem } from "@/lib/stock";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function InventoryAnalyticsPage() {
  await requirePageAccess("analytics-inventory");
  const [items, stock, ledger] = await Promise.all([
    prisma.item.findMany({ include: { uom: true, category: true } }),
    stockByItem(),
    prisma.stockLedger.findMany({ orderBy: { id: "asc" }, include: { item: true } }),
  ]);

  const valueOf = (i: { id: number; purchaseRate: unknown; saleRate: unknown }) =>
    (stock[i.id] ?? 0) * Number(i.purchaseRate ?? i.saleRate ?? 0);
  const totalValue = items.reduce((s, i) => s + valueOf(i), 0);
  const lowStock = items.filter((i) => (stock[i.id] ?? 0) <= Number(i.minStock ?? 0) + 0.001);
  const outOfStock = items.filter((i) => (stock[i.id] ?? 0) <= 0);

  // stock value by category
  const byCategory = new Map<string, number>();
  for (const i of items) {
    const cat = i.category?.name ?? "Uncategorised";
    byCategory.set(cat, (byCategory.get(cat) ?? 0) + valueOf(i));
  }
  const catData = [...byCategory.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value).slice(0, 10);

  // ABC analysis (ERPNext parity): value-ranked cumulative split
  const ranked = [...items].sort((a, b) => valueOf(b) - valueOf(a));
  const { abcRows } = ranked.reduce<{
    abcRows: { id: number; code: string; name: string; qty: number; value: number; cls: string; share: number }[];
    cum: number;
  }>(
    (acc, i) => {
      const val = valueOf(i);
      const nextCum = acc.cum + val;
      const share = totalValue > 0 ? nextCum / totalValue : 0;
      const cls = share <= 0.7 ? "A" : share <= 0.9 ? "B" : "C";
      acc.abcRows.push({ id: i.id, code: i.code, name: i.name, qty: stock[i.id] ?? 0, value: val, cls, share });
      acc.cum = nextCum;
      return acc;
    },
    { abcRows: [], cum: 0 },
  );
  const aCount = abcRows.filter((r) => r.cls === "A").length;

  // movement volume by item (top 8 by total moved qty)
  const moved = new Map<string, number>();
  for (const l of ledger) {
    const name = l.item?.name ?? `Item ${l.itemId}`;
    moved.set(name, (moved.get(name) ?? 0) + Number(l.qtyIn ?? 0) + Number(l.qtyOut ?? 0));
  }
  const movementData = [...moved.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value).slice(0, 8);

  const lowRows = lowStock.map((i) => ({
    id: i.id, code: i.code, name: i.name, qty: stock[i.id] ?? 0, min: Number(i.minStock ?? 0),
    uom: i.uom?.code ?? "", deficit: Math.max(Number(i.minStock ?? 0) - (stock[i.id] ?? 0), 0),
  }));

  return (
    <div>
      <PageHeader title="Inventory Analytics" subtitle="Stock value, ABC classification, movement volume and reorder signals" />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatTile label="Stock value" value={fmtMoney(totalValue)} tone="indigo" sub={`${items.length} items`} />
        <StatTile label="Low stock" value={String(lowStock.length)} tone={lowStock.length ? "amber" : "emerald"} sub="at or below minimum" />
        <StatTile label="Out of stock" value={String(outOfStock.length)} tone={outOfStock.length ? "rose" : "emerald"} sub="zero on hand" />
        <StatTile label="Class A items" value={String(aCount)} sub="70% of value (ABC)" />
      </div>

      <Card title="Stock value by category" className="mt-6">
        <BarChart data={catData} valueFmt={(v) => fmtMoney(v)} />
      </Card>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card title="Movement volume — top items">
          <BarChart data={movementData} color="#0ea5e9" alt="#bae6fd" />
        </Card>
        <Card title="Reorder list — low stock">
          <DataTable rows={lowRows} exportName="reorder-list"
            columns={[
              { key: "code", label: "Code" },
              { key: "name", label: "Item", type: "strong" },
              { key: "qty", label: "On hand", type: "qty" },
              { key: "min", label: "Min", type: "qty" },
              { key: "deficit", label: "Deficit", type: "qty" },
            ]} />
          {lowRows.length === 0 && <div className="px-4 pb-3 text-xs text-slate-400">All items above their minimum level.</div>}
        </Card>
      </div>

      <Card title="ABC classification (value-ranked)" className="mt-6">
        <DataTable rows={abcRows.slice(0, 15)} exportName="abc-analysis"
          columns={[
            { key: "code", label: "Code" },
            { key: "name", label: "Item", type: "strong" },
            { key: "qty", label: "Qty", type: "qty" },
            { key: "value", label: "Value", type: "money" },
            { key: "cls", label: "Class", type: "badge" },
            { key: "share", label: "Cum. share", type: "num" },
          ]} />
        <div className="px-4 pb-3 text-[11px] text-slate-400">
          A = items making the first 70% of stock value · B = next 20% · C = the tail. Focus procurement on A.
        </div>
      </Card>
    </div>
  );
}
