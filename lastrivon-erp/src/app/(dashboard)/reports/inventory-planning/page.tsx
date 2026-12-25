import Link from "next/link";
import type { ItemType } from "@prisma/client";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { DataTable, type Col } from "@/components/DataTable";
import { fmtDate, fmtMoney } from "@/lib/format";
import {
  DEAD_DAYS, inventoryPlanning, MOVEMENT_CLASS_LABELS, SLOW_DAYS,
  type MovementClass,
} from "@/lib/stockReports";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const idParam = (v: string | string[] | undefined) => {
  const id = posInt(first(v));
  return id && id <= 2_147_483_647 ? id : null;
};
const ITEM_TYPE_LABELS: Record<Exclude<ItemType, "SERVICE">, string> = {
  RAW_MATERIAL: "Raw material",
  SEMI_FINISHED: "Semi-finished",
  FINISHED: "Finished goods",
  CONSUMABLE: "Consumable",
};
const CLASS_ORDER: MovementClass[] = ["DEAD", "SLOW", "ACTIVE", "NO_STOCK"];
/** Lines carried to a new indent (keeps the link short). */
const INDENT_MAX_LINES = 40;

const inputCls = "rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300";
const labelCls = "mb-1 block text-xs font-medium text-slate-600";

/** Slow / dead stock and reorder suggestions from ATP, minimum level and reorder quantity. */
export default async function InventoryPlanningPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const rawType = first(sp.type);
  const type = rawType && Object.prototype.hasOwnProperty.call(ITEM_TYPE_LABELS, rawType) ? (rawType as ItemType) : null;
  const includeInactive = first(sp.inactive) === "1";
  const categories = await prisma.itemCategory.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });
  const categoryId = idParam(sp.categoryId);
  const category = categoryId ? categories.find((c) => c.id === categoryId) : undefined;

  const data = await inventoryPlanning({ type, categoryId: category?.id ?? null, includeInactive });
  const t = data.totals;

  const keep = new URLSearchParams();
  if (type) keep.set("type", type);
  if (category) keep.set("categoryId", String(category.id));
  if (includeInactive) keep.set("inactive", "1");
  const classHref = (c: MovementClass | "REORDER") => {
    const p = new URLSearchParams(keep);
    if (c === "REORDER") p.set("reorder", "REORDER"); else p.set("movementClass", c);
    return `/reports/inventory-planning?${p.toString()}`;
  };
  // The file export follows the table filters opened from the KPI cards (?movementClass= / ?reorder=).
  const csvParams = new URLSearchParams(keep);
  const urlClass = first(sp.movementClass);
  if (urlClass && (CLASS_ORDER as string[]).includes(urlClass)) csvParams.set("class", urlClass);
  if (first(sp.reorder) === "REORDER") csvParams.set("reorder", "1");
  csvParams.set("format", "csv");

  // "Raise indent" carries the net quantity still to order (after open POs and indents).
  const toIndent = data.rows.filter((r) => r.isActive && r.toOrder > 0).sort((a, b) => b.toOrder * b.rate - a.toOrder * a.rate);
  const indentLines = toIndent.slice(0, INDENT_MAX_LINES);
  const canIndent = can(user.role, "requisitions", "write") && indentLines.length > 0;
  const indentHref = `/requisitions/new?${new URLSearchParams({
    lines: indentLines.map((r) => `${r.itemId}:${r.toOrder}`).join(","),
    purpose: "Reorder from inventory planning: stock at or below the minimum level",
  }).toString()}`;

  const columns: Col[] = [
    { key: "code", label: "Item", type: "strong" },
    { key: "name", label: "Name" },
    { key: "category", label: "Category" },
    { key: "classLabel", label: "Movement", exportKey: "movementClass" },
    { key: "daysIdle", label: "Days idle" },
    { key: "lastMovement", label: "Last moved", type: "date" },
    { key: "onHand", label: "On hand", type: "qty" },
    { key: "reserved", label: "Reserved", type: "qty" },
    { key: "atp", label: "Available", type: "qty" },
    { key: "minStock", label: "Min level", type: "qty" },
    { key: "reorderQty", label: "Reorder qty", type: "qty" },
    { key: "onOrder", label: "On order", type: "qty" },
    { key: "openIndent", label: "Indented", type: "qty" },
    { key: "suggested", label: "Suggested", type: "qty" },
    { key: "toOrder", label: "Still to order", type: "qty" },
    { key: "value", label: "Stock value", type: "money" },
    { key: "vendor", label: "Preferred vendor" },
  ];
  const rows = data.rows.map((r) => ({
    id: r.itemId,
    href: `/items/${r.itemId}`,
    code: r.code,
    name: r.isActive ? r.name : `${r.name} (inactive)`,
    category: r.category ?? "-",
    movementClass: r.movementClass,
    classLabel: MOVEMENT_CLASS_LABELS[r.movementClass],
    reorder: r.needsReorder ? "REORDER" : "",
    daysIdle: r.daysIdle == null ? "-" : String(r.daysIdle),
    lastMovement: r.lastMovement,
    onHand: r.onHand,
    reserved: r.reserved,
    atp: r.atp,
    minStock: r.minStock,
    reorderQty: r.reorderQty ?? 0,
    onOrder: r.onOrder,
    openIndent: r.openIndent,
    suggested: r.suggested,
    toOrder: r.toOrder,
    value: r.value,
    vendor: r.preferredVendor ?? "-",
  }));
  const classCount = new Map<MovementClass, number>();
  for (const r of data.rows) classCount.set(r.movementClass, (classCount.get(r.movementClass) ?? 0) + 1);
  const filters = [
    {
      key: "movementClass",
      label: "Movement",
      options: CLASS_ORDER.filter((c) => classCount.has(c)).map((c) => ({ value: c, label: `${MOVEMENT_CLASS_LABELS[c]} (${classCount.get(c)})` })),
    },
    { key: "reorder", label: "Reorder", options: [{ value: "REORDER", label: `Needs reorder (${t.reorder})` }] },
  ];

  const kpis = [
    { label: "Stock value", value: fmtMoney(t.stockValue), note: `${t.items} items`, href: null, tone: "text-slate-900" },
    { label: `Slow moving (> ${SLOW_DAYS} days)`, value: fmtMoney(t.slowValue), note: `${t.slow} items`, href: classHref("SLOW"), tone: "text-amber-700" },
    { label: `Dead stock (> ${DEAD_DAYS} days)`, value: fmtMoney(t.deadValue), note: `${t.dead} items`, href: classHref("DEAD"), tone: "text-rose-700" },
    { label: "Needs reorder", value: t.reorder.toLocaleString("en-IN"), note: `${toIndent.length} still to order after open POs and indents`, href: classHref("REORDER"), tone: "text-indigo-700" },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Inventory Planning"
        subtitle={`Slow and dead stock by days since the last receipt, issue, production or dispatch, and reorder suggestions · as of ${fmtDate(data.asOf)}`}
        actions={
          <div className="flex flex-wrap gap-2">
            {canIndent && (
              <Link href={indentHref} className="rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700">
                Raise indent ({indentLines.length} {indentLines.length === 1 ? "item" : "items"})
              </Link>
            )}
            <Link href="/reports/stock-statement" className="rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">Stock statement</Link>
            <a href={`/api/stock-reports/inventory-planning?${csvParams.toString()}`} download className="rounded-md bg-white px-3 py-2 text-sm font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">Export CSV</a>
          </div>
        }
      />

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div>
          <label htmlFor="ip-type" className={labelCls}>Item type</label>
          <select id="ip-type" name="type" defaultValue={type ?? ""} className={inputCls}>
            <option value="">All stock items</option>
            {Object.entries(ITEM_TYPE_LABELS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="ip-category" className={labelCls}>Category</label>
          <select id="ip-category" name="categoryId" defaultValue={category ? String(category.id) : ""} className={inputCls}>
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <label className="flex items-center gap-2 py-2 text-sm text-slate-700">
          <input type="checkbox" name="inactive" value="1" defaultChecked={includeInactive} className="h-4 w-4 rounded border-slate-300" />
          Include inactive items
        </label>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show</button>
        <Link href="/reports/inventory-planning" className="px-1 py-2 text-sm font-medium text-indigo-700 hover:underline">Reset</Link>
      </form>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => {
          const body = (
            <>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{k.label}</div>
              <div className={`mt-1 text-lg font-bold tabular-nums ${k.tone}`}>{k.value}</div>
              <div className="text-xs text-slate-500">{k.note}</div>
            </>
          );
          return k.href ? (
            <Link key={k.label} href={k.href} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 hover:ring-indigo-300">{body}</Link>
          ) : (
            <div key={k.label} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">{body}</div>
          );
        })}
      </div>

      <DataTable
        rows={rows}
        columns={columns}
        rowHrefKey="href"
        pageSize={25}
        filters={filters}
        searchKeys={["code", "name", "category", "vendor"]}
        searchPlaceholder="Search item, category or vendor"
        exportName="inventory-planning"
        emptyText="No stock items match this filter."
        emptyAction={can(user.role, "items", "write") ? { href: "/items/new", label: "Add an item" } : undefined}
      />

      <p className="text-xs text-slate-500">
        Slow moving: stock on hand with no receipt, issue, production or dispatch for more than {SLOW_DAYS} days; dead stock: more than {DEAD_DAYS} days
        (moves between stores do not count). Suggested = the larger of the reorder quantity and (minimum level − available) when available stock is at or
        below the minimum level; still to order deducts open purchase orders and indents. Available = stock in stores − held lots − reservations.
      </p>
    </div>
  );
}
