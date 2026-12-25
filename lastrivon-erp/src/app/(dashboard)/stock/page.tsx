import type { Prisma } from "@prisma/client";
import Link from "next/link";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { LinkButton, PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { stockBuckets, type BucketRow } from "@/lib/stockReports";
import { refCategory, STOCK_REF_CATEGORY_LABELS } from "@/lib/stockRefTypes";
import { WAREHOUSE_KINDS, WAREHOUSE_KIND_LABELS } from "@/lib/warehouseKindMeta";

export const dynamic = "force-dynamic";

const LIMIT = 200;
/** Rows in the stock-position (bucket) table; the stock statement report lists everything. */
const POSITION_LIMIT = 100;

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
/** A record id from the URL; anything else (text, decimals, out-of-range) is ignored. */
const idParam = (v: string | string[] | undefined) => {
  const id = posInt(first(v));
  return id && id <= 2_147_483_647 ? id : null;
};

const qtyCls = "px-3 py-2 text-right text-sm tabular-nums";

/** "12 QC hold · 3 rejected · …" for the blocked cell's tooltip and the item breakdown. */
function blockedParts(r: BucketRow): string {
  const parts = [
    r.qcHold ? `${fmtQty(r.qcHold)} in QC hold` : "",
    r.rejected ? `${fmtQty(r.rejected)} in the rejection store` : "",
    r.held ? `${fmtQty(r.held)} in held lots` : "",
    r.pendingGrn ? `${fmtQty(r.pendingGrn)} received on pending GRNs` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "Nothing blocked";
}

export default async function StockPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("stock");
  const sp = await searchParams;
  const [items, warehouses] = await Promise.all([
    prisma.item.findMany({ orderBy: { code: "asc" } }),
    prisma.warehouse.findMany({ orderBy: { code: "asc" } }),
  ]);
  // ?itemId= / ?warehouseId= (inventory dashboard links) filter the ledger; an id that is not a
  // real item / warehouse is ignored, so the selects and the table always agree.
  const itemId = idParam(sp.itemId);
  const warehouseId = idParam(sp.warehouseId);
  const item = itemId ? items.find((i) => i.id === itemId) : undefined;
  const warehouse = warehouseId ? warehouses.find((w) => w.id === warehouseId) : undefined;
  const where: Prisma.StockLedgerWhereInput = {};
  if (item) where.itemId = item.id;
  if (warehouse) where.warehouseId = warehouse.id;
  const ledger = await prisma.stockLedger.findMany({
    where, orderBy: [{ date: "desc" }, { id: "desc" }], take: LIMIT,
    include: { item: true, warehouse: true },
  });
  // Stock position by bucket (round 3): available / reserved / shop floor / blocked, same filters.
  const position = await stockBuckets({ itemId: item?.id ?? null, warehouseId: warehouse?.id ?? null, take: POSITION_LIMIT });
  const canReports = can(user.role, "reports", "read");
  const filterQs = [item ? `itemId=${item.id}` : "", warehouse ? `warehouseId=${warehouse.id}` : ""].filter(Boolean).join("&");
  const one = item ? position.rows.find((r) => r.itemId === item.id) : undefined;
  const kindValues = WAREHOUSE_KINDS.filter((k) => position.totals.byKindValue[k] > 0);

  return (
    <div>
      <PageHeader
        title="Stock Ledger"
        subtitle="Stock position by bucket, and every movement with qty-in / qty-out and a running balance per item and warehouse"
        actions={
          <div className="flex flex-wrap gap-2">
            <LinkButton href={item ? `/stock/availability?itemId=${item.id}` : "/stock/availability"} label="Availability (ATP)" variant="secondary" />
            {canReports && <LinkButton href={`/reports/stock-statement${filterQs ? `?${filterQs}` : ""}`} label="Stock statement" variant="secondary" />}
            {canReports && <LinkButton href="/reports/inventory-planning" label="Inventory planning" variant="secondary" />}
          </div>
        }
      />
      {/* Keyed by the filter so the selects show the new values after a client-side link (they are uncontrolled). */}
      <form key={`${item?.id ?? ""}:${warehouse?.id ?? ""}`} method="get" className="mb-4 flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div className="min-w-0 max-w-full">
          <label htmlFor="f-itemId" className="mb-1 block text-xs font-medium text-slate-600">Item</label>
          <select id="f-itemId" name="itemId" defaultValue={item ? String(item.id) : ""} className="max-w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300">
            <option value="">All items</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
          </select>
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="f-warehouseId" className="mb-1 block text-xs font-medium text-slate-600">Warehouse</label>
          <select id="f-warehouseId" name="warehouseId" defaultValue={warehouse ? String(warehouse.id) : ""} className="max-w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300">
            <option value="">All warehouses</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </div>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Apply</button>
        {(item || warehouse) && (
          <Link href="/stock" className="px-1 py-2 text-sm font-medium text-indigo-700 hover:underline">Clear filters</Link>
        )}
      </form>

      <section aria-labelledby="stock-position-title" className="mb-5 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="stock-position-title" className="text-sm font-semibold text-slate-800">
            Stock position{warehouse ? ` in ${warehouse.code}` : ""}
          </h2>
          <p className="text-xs text-slate-500">
            Available = stock in stores − held lots − reserved. Blocked = QC hold + rejection store + held lots + received on pending GRNs.
          </p>
        </div>
        <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[
            { label: "Available", value: position.totals.availableValue, tone: "text-emerald-700" },
            { label: "Reserved", value: position.totals.reservedValue, tone: "text-indigo-700" },
            { label: "Shop floor (WIP)", value: position.totals.wipValue, tone: "text-sky-700" },
            { label: "Blocked", value: position.totals.blockedValue, tone: "text-amber-700" },
          ].map((k) => (
            <div key={k.label} className="rounded-lg bg-slate-50 p-3 ring-1 ring-slate-100">
              <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
              <div className={`mt-0.5 text-lg font-bold tabular-nums ${k.tone}`}>{fmtMoney(k.value)}</div>
            </div>
          ))}
        </div>
        {kindValues.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-2 text-xs text-slate-600" aria-label="Stock value by warehouse type">
            {kindValues.map((k) => (
              <span key={k} className="rounded-full bg-slate-100 px-2.5 py-1">
                {WAREHOUSE_KIND_LABELS[k]}: <span className="font-semibold tabular-nums">{fmtMoney(position.totals.byKindValue[k])}</span>
              </span>
            ))}
          </div>
        )}
        {one && one.blocked > 0 && <p className="mb-2 text-xs text-amber-700">{one.code} blocked: {blockedParts(one)}.</p>}
        <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full border-collapse">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2 text-left">Item</th>
                <th className="px-3 py-2 text-right">On hand</th>
                <th className="px-3 py-2 text-right">Available</th>
                <th className="px-3 py-2 text-right">Reserved</th>
                <th className="px-3 py-2 text-right">WIP</th>
                <th className="px-3 py-2 text-right">Blocked</th>
                <th className="px-3 py-2 text-right">Value</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {position.rows.length === 0 && (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-sm text-slate-400">No stock, reservation or pending receipt for this filter.</td></tr>
              )}
              {position.rows.map((r) => (
                <tr key={r.itemId} className="hover:bg-slate-50/60">
                  <td className="px-3 py-2 text-sm">
                    <Link href={`/stock/availability?itemId=${r.itemId}`} className="font-medium text-indigo-700 hover:underline">{r.code}</Link>
                    <span className="text-slate-600"> · {r.name}</span>
                    {r.uom && <span className="ml-1 text-[11px] text-slate-400">{r.uom}</span>}
                    {r.inactive > 0 && <span className="ml-1 text-[11px] text-rose-600">{fmtQty(r.inactive)} in inactive warehouses</span>}
                  </td>
                  <td className={qtyCls}>{fmtQty(r.onHand)}</td>
                  <td className={`${qtyCls} ${r.available < -0.0005 ? "font-semibold text-rose-700" : "text-emerald-700"}`}>
                    {fmtQty(r.available)}{r.available < -0.0005 && <span className="ml-1 text-[11px]">over-reserved</span>}
                  </td>
                  <td className={qtyCls}>{r.reserved ? fmtQty(r.reserved) : "-"}</td>
                  <td className={qtyCls}>{r.wip ? fmtQty(r.wip) : "-"}</td>
                  <td className={`${qtyCls} ${r.blocked ? "text-amber-700" : ""}`} title={blockedParts(r)}>{r.blocked ? fmtQty(r.blocked) : "-"}</td>
                  <td className={qtyCls}>{fmtMoney(r.onHandValue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {position.truncated && (
          <p className="mt-2 text-xs text-slate-500">
            Showing the first {POSITION_LIMIT} of {position.totals.items} items
            {canReports ? <> — the <Link href="/reports/stock-statement" className="text-indigo-700 hover:underline">stock statement</Link> lists every item.</> : " — pick an item to narrow the list."}
          </p>
        )}
      </section>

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
                <td className="px-3 py-2 text-sm">
                  {l.refType}
                  <span className="ml-1 text-[11px] text-slate-400">{STOCK_REF_CATEGORY_LABELS[refCategory(l.refType)]}</span>
                </td>
                <td className="px-3 py-2 text-right text-sm text-emerald-600">{Number(l.qtyIn) ? fmtQty(Number(l.qtyIn)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm text-rose-600">{Number(l.qtyOut) ? fmtQty(Number(l.qtyOut)) : ""}</td>
                <td className="px-3 py-2 text-right text-sm font-semibold">{fmtQty(Number(l.balance))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {ledger.length === LIMIT && (
        <p className="mt-2 text-xs text-slate-500">
          Showing the latest {LIMIT} movements
          {item && warehouse ? " for this item and warehouse." : item || warehouse ? " — add the other filter to see older ones." : " — pick an item or warehouse to see older ones."}
        </p>
      )}
    </div>
  );
}
