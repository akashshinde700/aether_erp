import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function StockPage({ searchParams }: { searchParams: Promise<Record<string, string>> }) {
  await requirePageAccess("stock");
  const sp = await searchParams;
  const [items, warehouses] = await Promise.all([prisma.item.findMany({ orderBy: { code: "asc" } }), prisma.warehouse.findMany()]);
  const itemId = sp.itemId ? Number(sp.itemId) : null;
  const warehouseId = sp.warehouseId ? Number(sp.warehouseId) : null;
  const where: Prisma.StockLedgerWhereInput = {};
  if (itemId) where.itemId = itemId;
  if (warehouseId) where.warehouseId = warehouseId;
  const ledger = await prisma.stockLedger.findMany({
    where, orderBy: [{ date: "desc" }, { id: "desc" }], take: 200,
    include: { item: true, warehouse: true },
  });

  return (
    <div>
      <PageHeader title="Stock Ledger" subtitle="Every movement posts qty-in / qty-out with a running balance per item and warehouse" />
      <form method="get" className="mb-4 flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div>
          <label htmlFor="f-itemId" className="mb-1 block text-xs font-medium text-slate-600">Item</label>
          <select id="f-itemId" name="itemId" defaultValue={sp.itemId ?? ""} className="rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300">
            <option value="">All items</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="f-warehouseId" className="mb-1 block text-xs font-medium text-slate-600">Warehouse</label>
          <select id="f-warehouseId" name="warehouseId" defaultValue={sp.warehouseId ?? ""} className="rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300">
            <option value="">All warehouses</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </div>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Apply</button>
      </form>
      <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
        <table className="w-full border-collapse">
          <thead>
            <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="px-3 py-2 text-left">Date</th><th className="px-3 py-2 text-left">Item</th>
              <th className="px-3 py-2 text-left">Warehouse</th><th className="px-3 py-2 text-left">Ref</th>
              <th className="px-3 py-2 text-left">Type</th><th className="px-3 py-2 text-right">Qty In</th>
              <th className="px-3 py-2 text-right">Qty Out</th><th className="px-3 py-2 text-right">Balance</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 bg-white">
            {ledger.length === 0 && <tr><td colSpan={8} className="px-3 py-8 text-center text-sm text-slate-400">No movements for this filter.</td></tr>}
            {ledger.map((l) => (
              <tr key={l.id} className="hover:bg-slate-50/60">
                <td className="px-3 py-2 text-sm">{fmtDate(l.date)}</td>
                <td className="px-3 py-2 text-sm font-medium">{l.item.code} · {l.item.name}</td>
                <td className="px-3 py-2 text-sm">{l.warehouse.name}</td>
                <td className="px-3 py-2 text-sm">{l.refNo ?? "-"}</td>
                <td className="px-3 py-2 text-sm">{l.refType}</td>
                <td className="px-3 py-2 text-right text-sm text-emerald-600">{Number(l.qtyIn) ? fmtQty(Number(l.qtyIn)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm text-rose-600">{Number(l.qtyOut) ? fmtQty(Number(l.qtyOut)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm font-semibold">{fmtQty(Number(l.balance))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
