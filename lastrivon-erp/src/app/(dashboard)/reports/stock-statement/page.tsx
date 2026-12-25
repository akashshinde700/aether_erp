import Link from "next/link";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { DataTable, type Col } from "@/components/DataTable";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { fyOf, fyRange, getControls } from "@/lib/controls";
import {
  addDays, isIsoDay, monthStart, stockStatement, STATEMENT_FIELD_LABELS, STATEMENT_FIELD_OF, STATEMENT_MAX_ROWS,
  type StatementGroup, type StockStatement,
} from "@/lib/stockReports";
import { STOCK_REF_CATEGORIES, STOCK_REF_TYPES, type StockRefCategory } from "@/lib/stockRefTypes";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const idParam = (v: string | string[] | undefined) => {
  const id = posInt(first(v));
  return id && id <= 2_147_483_647 ? id : null;
};
const isoOf = (d: Date) => d.toISOString().slice(0, 10);

/** Registered ledger refTypes per category (the column each one lands in). */
const typesByCategory = new Map<StockRefCategory, string[]>();
for (const [type, cat] of Object.entries(STOCK_REF_TYPES).sort(([a], [b]) => a.localeCompare(b))) {
  typesByCategory.set(cat, [...(typesByCategory.get(cat) ?? []), type]);
}

const inputCls = "rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300";
const labelCls = "mb-1 block text-xs font-medium text-slate-600";

/** Period stock statement: opening + movements by category = closing, per item and warehouse. */
export default async function StockStatementPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const today = todayISO();
  const rawFrom = first(sp.from);
  const rawTo = first(sp.to);
  const to = isIsoDay(rawTo) ? rawTo : today;
  const from = isIsoDay(rawFrom) ? rawFrom : monthStart(to);
  const ignoredDates = Boolean((rawFrom && !isIsoDay(rawFrom)) || (rawTo && !isIsoDay(rawTo)));
  const group: StatementGroup = first(sp.group) === "item" ? "item" : "warehouse";
  const q = (first(sp.q) ?? "").trim().slice(0, 100);

  const [items, warehouses, controls] = await Promise.all([
    prisma.item.findMany({ where: { type: { not: "SERVICE" } }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
    prisma.warehouse.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, isActive: true } }),
    getControls(),
  ]);
  const itemId = idParam(sp.itemId);
  const warehouseId = idParam(sp.warehouseId);
  const item = itemId ? items.find((i) => i.id === itemId) : undefined;
  const warehouse = warehouseId ? warehouses.find((w) => w.id === warehouseId) : undefined;

  let data: StockStatement | null = null;
  let error: string | null = null;
  try {
    data = await stockStatement({ from, to, itemId: item?.id ?? null, warehouseId: warehouse?.id ?? null, q: q || null, group });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    error = e.message;
  }

  // Period presets keep the other filters.
  const keep = new URLSearchParams();
  if (item) keep.set("itemId", String(item.id));
  if (warehouse) keep.set("warehouseId", String(warehouse.id));
  if (q) keep.set("q", q);
  if (group === "item") keep.set("group", "item");
  const href = (f: string, t: string) => {
    const p = new URLSearchParams(keep);
    p.set("from", f);
    p.set("to", t);
    return `/reports/stock-statement?${p.toString()}`;
  };
  const thisMonth = monthStart(today);
  const lastMonthEnd = addDays(thisMonth, -1);
  const fy = fyRange(fyOf(today, controls.fyStartMonth), controls.fyStartMonth);
  const lastFy = fyRange(fyOf(addDays(isoOf(fy.from), -1), controls.fyStartMonth), controls.fyStartMonth);
  const presets = [
    { label: "This month", from: thisMonth, to: today },
    { label: "Last month", from: monthStart(lastMonthEnd), to: lastMonthEnd },
    { label: `FY ${fy.label} to date`, from: isoOf(fy.from), to: today },
    { label: `FY ${lastFy.label}`, from: isoOf(lastFy.from), to: isoOf(lastFy.to) },
  ];
  const csvParams = new URLSearchParams(keep);
  csvParams.set("from", from);
  csvParams.set("to", to);
  csvParams.set("format", "csv");

  const showWarehouse = group === "warehouse" || Boolean(warehouse);
  const fields = data?.usedFields ?? [];
  const columns: Col[] = [
    { key: "itemCode", label: "Item", type: "strong" },
    { key: "itemName", label: "Name" },
    ...(showWarehouse ? [{ key: "warehouse", label: "Warehouse" } as Col] : []),
    { key: "uom", label: "Unit" },
    { key: "opening", label: "Opening", type: "qty" },
    ...fields.map((f) => ({ key: f, label: STATEMENT_FIELD_LABELS[f], type: "qty" }) as Col),
    { key: "closing", label: "Closing", type: "qty" },
    { key: "reserved", label: "Reserved (now)", type: "qty" },
    { key: "atp", label: "Available (now)", type: "qty" },
    { key: "rate", label: "Unit value", type: "money" },
    { key: "closingValue", label: "Closing value", type: "money" },
  ];
  const rows = (data?.rows ?? []).map((r) => {
    const link = new URLSearchParams({ itemId: String(r.itemId) });
    if (r.warehouseId) link.set("warehouseId", String(r.warehouseId));
    return {
      id: r.key,
      href: `/stock?${link.toString()}`,
      itemCode: r.itemCode,
      itemName: r.itemName,
      warehouse: r.warehouseCode ? `${r.warehouseCode} · ${r.warehouseName}` : "All warehouses",
      uom: r.uom ?? "-",
      opening: r.opening,
      ...Object.fromEntries(fields.map((f) => [f, r[f]])),
      closing: r.closing,
      reserved: r.reserved,
      atp: r.atp,
      rate: r.rate,
      closingValue: r.closingValue,
    };
  });

  return (
    <div className="space-y-5">
      <PageHeader
        title="Stock Statement"
        subtitle={`Opening + receipts, issues, production, outward, returns, transfers and adjustments = closing · ${fmtDate(from)} to ${fmtDate(to)}`}
        actions={
          <div className="flex flex-wrap gap-2">
            <Link href="/reports/inventory-planning" className="rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">Inventory planning</Link>
            <Link href="/reports/bom-variance" className="rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">BOM variance</Link>
            <a href={`/api/stock-reports/statement?${csvParams.toString()}`} download className="rounded-md bg-white px-3 py-2 text-sm font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">Export CSV</a>
          </div>
        }
      />

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div>
          <label htmlFor="ss-from" className={labelCls}>From</label>
          <input id="ss-from" type="date" name="from" defaultValue={from} className={inputCls} />
        </div>
        <div>
          <label htmlFor="ss-to" className={labelCls}>To</label>
          <input id="ss-to" type="date" name="to" defaultValue={to} className={inputCls} />
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="ss-item" className={labelCls}>Item</label>
          <select id="ss-item" name="itemId" defaultValue={item ? String(item.id) : ""} className={`${inputCls} max-w-full`}>
            <option value="">All items</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
          </select>
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="ss-wh" className={labelCls}>Warehouse</label>
          <select id="ss-wh" name="warehouseId" defaultValue={warehouse ? String(warehouse.id) : ""} className={`${inputCls} max-w-full`}>
            <option value="">All warehouses</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}{w.isActive ? "" : " (inactive)"}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="ss-q" className={labelCls}>Code or name</label>
          <input id="ss-q" name="q" defaultValue={q} placeholder="Search items" className={inputCls} />
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="ss-group" className={labelCls}>Rows</label>
          <select id="ss-group" name="group" defaultValue={group} className={`${inputCls} max-w-full`}>
            <option value="warehouse">Per item and warehouse</option>
            <option value="item">Per item (all warehouses)</option>
          </select>
        </div>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show statement</button>
        <Link href="/reports/stock-statement" className="px-1 py-2 text-sm font-medium text-indigo-700 hover:underline">Reset</Link>
      </form>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-slate-500">Period:</span>
        {presets.map((p) => {
          const active = p.from === from && p.to === to;
          return (
            <Link key={p.label} href={href(p.from, p.to)}
              className={`rounded-full px-2.5 py-1 font-medium ring-1 ${active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50"}`}>
              {p.label}
            </Link>
          );
        })}
      </div>

      {ignoredDates && <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">A date in the link was not a valid YYYY-MM-DD day and was replaced by the default period.</p>}
      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">{error}</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[
              { label: "Items", value: data.totals.items.toLocaleString("en-IN") },
              { label: "Rows", value: data.totals.rows.toLocaleString("en-IN") },
              { label: "Movements in period", value: data.totals.movements.toLocaleString("en-IN") },
              { label: "Closing value", value: fmtMoney(data.totals.closingValue) },
            ].map((k) => (
              <div key={k.label} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{k.label}</div>
                <div className="mt-1 text-lg font-bold text-slate-900 tabular-nums">{k.value}</div>
              </div>
            ))}
          </div>
          {data.truncated && (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
              Only the first {STATEMENT_MAX_ROWS.toLocaleString("en-IN")} rows are shown — pick an item, a warehouse or a shorter search to see the rest.
            </p>
          )}
          <DataTable
            rows={rows}
            columns={columns}
            rowHrefKey="href"
            pageSize={25}
            exportName={`stock-statement-${from}-to-${to}`}
            searchKeys={["itemCode", "itemName", "warehouse"]}
            searchPlaceholder="Search item or warehouse"
            emptyText="No stock and no movements for this filter and period."
            emptyAction={can(user.role, "stock-entries", "write") ? { href: "/stock-entries/new", label: "Post opening stock" } : undefined}
          />
          <p className="text-xs text-slate-500">
            Columns are signed nets (qty in − qty out) of each movement category; empty categories are hidden.
            Opening is every movement dated before {fmtDate(from)}; closing equals the ledger balance at the end of {fmtDate(to)}.
            Reserved and available are today&apos;s figures, and values use today&apos;s unit value (weighted-average GRN cost, then purchase rate, standard cost or BOM roll-up).
            Click a row to open its stock ledger.
          </p>
          <details className="rounded-xl bg-white p-4 text-xs text-slate-600 shadow-sm ring-1 ring-slate-200">
            <summary className="cursor-pointer text-sm font-medium text-slate-800">Which ledger movement types go in which column</summary>
            <dl className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {STOCK_REF_CATEGORIES.filter((c) => c !== "OTHER").map((c) => (
                <div key={c}>
                  <dt className="font-semibold text-slate-700">{STATEMENT_FIELD_LABELS[STATEMENT_FIELD_OF[c]]}</dt>
                  <dd className="mt-0.5 break-words font-mono text-[11px] text-slate-500">{typesByCategory.get(c)?.join(", ") || "-"}</dd>
                </div>
              ))}
              <div>
                <dt className="font-semibold text-slate-700">{STATEMENT_FIELD_LABELS.other}</dt>
                <dd className="mt-0.5 text-slate-500">Any type not listed here (older or custom entries).</dd>
              </div>
            </dl>
          </details>
        </>
      )}
    </div>
  );
}
