import Link from "next/link";
import { CalendarClock, Factory, PackageCheck, ScanBarcode, Truck } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { businessDay, fmtDate, fmtQty } from "@/lib/format";
import { ALLOC_META, LOT_STATUSES, LOT_STATUS_LABEL, SOURCE_LABEL, round3, type LotSourceName, type LotStatusName } from "@/lib/lots";
import { DataTable } from "@/components/DataTable";
import { Card, PageHeader, cn } from "@/components/ui";
import { LotsTabs } from "@/components/lots/LotsTabs";
import { ExpiryChip, Kpi, LotStatusBadge, Note } from "@/components/lots/LotBits";
import { ExpireDueButton } from "@/components/lots/ExpireDueButton";
import { listLots, lotOverview, pendingLotWork } from "@/server/api/lots";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const EXPIRY_FILTERS = [
  { value: "", label: "Any expiry" },
  { value: "30", label: "Expiring in 30 days" },
  { value: "expired", label: "Past expiry, with stock" },
  { value: "none", label: "No expiry date" },
];

/** This page's URL with some params replaced (string) or removed (null). */
function hrefWith(sp: Search, patch: Record<string, string | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k in patch || v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) qs.append(k, one);
  }
  for (const [k, v] of Object.entries(patch)) if (v !== null && v !== "") qs.set(k, v);
  const s = qs.toString();
  return s ? `/lots?${s}` : "/lots";
}

export default async function LotsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("lots");
  const sp = await searchParams;
  const rawStatus = (first(sp.status) ?? "").trim().toUpperCase();
  const status = (LOT_STATUSES as readonly string[]).includes(rawStatus) ? (rawStatus as LotStatusName) : null;
  const itemId = posInt(first(sp.item));
  const warehouseId = posInt(first(sp.wh));
  const expiry = ["30", "expired", "none"].includes(first(sp.expiry) ?? "") ? (first(sp.expiry) as string) : null;
  const rawSource = first(sp.source) ?? "";
  const source = Object.keys(SOURCE_LABEL).includes(rawSource) ? (rawSource as LotSourceName) : null;
  const withStock = first(sp.stock) === "1";
  const canWrite = can(user.role, "lots", "write");

  const [overview, pending, base, items, warehouses] = await Promise.all([
    lotOverview(),
    pendingLotWork(user),
    listLots({ itemId, warehouseId, expiry, source, withStock }),
    prisma.item.findMany({ where: { OR: [{ lotTracked: true }, { serialTracked: true }] }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
    prisma.warehouse.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
  ]);
  const today = businessDay();
  const counts: Record<string, number> = {};
  for (const l of base) counts[l.status] = (counts[l.status] ?? 0) + 1;
  const lots = status ? base.filter((l) => l.status === status) : base;
  const rows = lots.map((l) => {
    const qty = Number(l.qtyAvailable);
    return {
      id: l.id,
      lotNo: l.lotNo,
      supplierLotNo: l.supplierLotNo ?? "",
      itemCode: l.item.code,
      itemName: l.item.name,
      source: `${SOURCE_LABEL[l.sourceType as LotSourceName] ?? l.sourceType}${l.sourceNo && l.sourceNo !== "OPENING" ? ` · ${l.sourceNo}` : ""}`,
      sourceNo: l.sourceNo ?? "",
      party: l.party?.name ?? "",
      stores: l.stores.map((s) => `${s.code} ${fmtQty(s.qty)}`).join(" · ") || (l.warehouse?.code ? `${l.warehouse.code} (empty)` : "-"),
      received: Number(l.qtyReceived),
      available: qty,
      uom: l.item.uom?.code ?? "",
      serials: l._count.serials,
      mfg: l.mfgDate,
      expiryCell: <ExpiryChip expiry={l.expiryDate} today={today} />,
      expiryISO: l.expiryDate ? l.expiryDate.toISOString().slice(0, 10) : "",
      statusCell: <LotStatusBadge status={l.status} />,
      statusRaw: l.status,
    };
  });
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(r.uom || "units", round3((totals.get(r.uom || "units") ?? 0) + r.available));
  const filtered = !!(itemId || warehouseId || expiry || source || withStock || status);
  const pendingCount = pending.receipts.length + pending.production.length + pending.allocations.length;

  return (
    <div>
      <PageHeader title="Lots & serial numbers" subtitle="Which lot and serial every quantity belongs to — an overlay on the stock ledger, with FEFO, QC release and recall" />
      <LotsTabs active="lots" />

      {overview.trackedItems === 0 ? (
        <Card>
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <ScanBarcode className="h-10 w-10 text-indigo-400" aria-hidden />
            <div>
              <p className="text-base font-semibold text-slate-800">No item is lot- or serial-tracked yet</p>
              <p className="mt-1 max-w-md text-sm text-slate-500">Turn on lot / batch or serial tracking for the items you need to trace — raw material heats, consumables with a shelf life, finished goods with serial numbers.</p>
            </div>
            <Link href="/lots/settings" className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">Choose items to track</Link>
          </div>
        </Card>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Kpi label="Lots with stock" value={overview.withStock} href="/lots?stock=1" hint={`${overview.trackedItems} tracked item${overview.trackedItems === 1 ? "" : "s"}`} />
            <Kpi label="In quarantine" value={overview.withStockByStatus.QUARANTINE ?? 0} tone={(overview.withStockByStatus.QUARANTINE ?? 0) > 0 ? "amber" : "slate"} href="/lots?status=QUARANTINE&stock=1" hint="Awaiting QC release" />
            <Kpi label="On hold" value={overview.withStockByStatus.ON_HOLD ?? 0} tone={(overview.withStockByStatus.ON_HOLD ?? 0) > 0 ? "amber" : "slate"} href="/lots?status=ON_HOLD&stock=1" hint="Blocked with a reason" />
            <Kpi label="Expiring ≤ 30 days" value={overview.expiring} tone={overview.expiring > 0 ? "amber" : "slate"} href="/lots?expiry=30" icon={<CalendarClock className="h-3.5 w-3.5" aria-hidden />} />
            <Kpi label="Past expiry" value={overview.expiredDue} tone={overview.expiredDue > 0 ? "rose" : "slate"} href="/lots?expiry=expired" hint="Still marked usable" />
            <Kpi label="Serials in stock" value={overview.serialsInStock} href="/lots/serials?status=IN_STOCK" />
          </div>

          {overview.expiredDue > 0 && (
            <Note tone="error">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{overview.expiredDue} lot{overview.expiredDue === 1 ? " is" : "s are"} past expiry but still marked usable. FEFO already skips them; mark them expired to block every use.</span>
                {canWrite && <ExpireDueButton count={overview.expiredDue} />}
              </div>
            </Note>
          )}

          {pendingCount > 0 && (
            <Card title="Waiting for lots" actions={<Link href="/lots/allocate" className="text-xs font-medium text-indigo-700 hover:underline">All open work</Link>}>
              <div className="grid gap-4 md:grid-cols-3">
                <PendingList title="Receipts to put into lots" icon={<PackageCheck className="h-4 w-4 text-sky-600" aria-hidden />} empty="Every accepted receipt is in lots."
                  items={pending.receipts.map((r) => ({ key: `g${r.grnLineId}`, href: `/grn/${r.grnId}#lots`, title: `${r.grnNo} · ${r.itemCode}`, sub: `${r.supplier} · ${fmtDate(r.date)}`, qty: `${fmtQty(r.remaining)} ${r.uom}` }))} />
                <PendingList title="Production output / consumption" icon={<Factory className="h-4 w-4 text-violet-600" aria-hidden />} empty="Every completed batch is in lots."
                  items={pending.production.map((b) => ({ key: `b${b.batchId}`, href: `/production/${b.batchId}#lots`, title: `${b.batchNo} · ${b.itemCode}`, sub: fmtDate(b.date), qty: `${fmtQty(b.remaining)} ${b.uom}` }))} />
                <PendingList title="Documents to allocate" icon={<Truck className="h-4 w-4 text-emerald-600" aria-hidden />} empty="Every issue and dispatch is allocated."
                  items={pending.allocations.map((d) => ({
                    key: `${d.refType}${d.refId}`, href: `/lots/allocate?refType=${d.refType}&refId=${d.refId}`,
                    title: `${d.refNo}`, sub: `${ALLOC_META[d.refType].label}${d.status === "CANCELLED" ? " (cancelled)" : ""}${d.party ? ` · ${d.party}` : ""} · ${d.items.slice(0, 3).join(", ")}`,
                    qty: d.over > 0 ? `+${fmtQty(d.over)} over` : `${fmtQty(d.remaining)} open`, warn: d.over > 0,
                  }))} />
              </div>
            </Card>
          )}

          <Card>
            <form method="get" action="/lots" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" role="search" aria-label="Filter lots">
              {status && <input type="hidden" name="status" value={status} />}
              <label className="col-span-2 block sm:col-span-1 lg:col-span-2">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Item</span>
                <select name="item" defaultValue={itemId ? String(itemId) : ""} className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                  <option value="">All tracked items</option>
                  {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Warehouse</span>
                <select name="wh" defaultValue={warehouseId ? String(warehouseId) : ""} className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                  <option value="">All</option>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Expiry</span>
                <select name="expiry" defaultValue={expiry ?? ""} className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                  {EXPIRY_FILTERS.map((e) => <option key={e.value} value={e.value}>{e.label}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-slate-600">Source</span>
                <select name="source" defaultValue={source ?? ""} className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                  <option value="">Any source</option>
                  {Object.entries(SOURCE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
              <div className="flex items-end gap-2">
                <label className="flex items-center gap-1.5 pb-2 text-xs text-slate-700">
                  <input type="checkbox" name="stock" value="1" defaultChecked={withStock} className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                  With stock
                </label>
                <button type="submit" className="ml-auto rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">Apply</button>
                {filtered && <Link href="/lots" className="pb-2 text-xs text-slate-500 underline hover:text-slate-700">Reset</Link>}
              </div>
            </form>

            <nav aria-label="Lot status" className="mt-3 flex flex-wrap gap-1.5">
              <StatusChip href={hrefWith(sp, { status: null })} label="All" count={base.length} on={!status} />
              {LOT_STATUSES.map((s) => (
                <StatusChip key={s} href={hrefWith(sp, { status: s })} label={LOT_STATUS_LABEL[s]} count={counts[s] ?? 0} on={status === s} status={s} />
              ))}
            </nav>
          </Card>

          <DataTable rows={rows} rowHrefPattern="/lots/" pageSize={25} exportName="lots"
            searchKeys={["lotNo", "supplierLotNo", "itemCode", "itemName", "sourceNo", "party", "stores"]}
            searchPlaceholder="Search lot no, heat no, item, GRN / batch no, supplier"
            emptyText={filtered ? "No lots match these filters." : "No lots recorded yet. Record lots from an accepted GRN, a completed production batch, or as opening stock."}
            emptyAction={filtered ? { href: "/lots", label: "Clear filters" } : { href: "/lots/reconciliation", label: "Put stock on hand into lots" }}
            columns={[
              { key: "lotNo", label: "Lot no", type: "docnum" },
              { key: "itemCode", label: "Item", type: "strong" },
              { key: "itemName", label: "Description" },
              { key: "supplierLotNo", label: "Supplier lot / heat" },
              { key: "source", label: "Source" },
              { key: "stores", label: "Stock by store" },
              { key: "available", label: "Available", type: "qty" },
              { key: "uom", label: "UOM" },
              { key: "mfg", label: "Mfg", type: "date" },
              { key: "expiryCell", label: "Expiry", exportKey: "expiryISO" },
              { key: "statusCell", label: "Status", exportKey: "statusRaw" },
            ]} />
          {rows.length > 0 && (
            <p className="text-right text-xs text-slate-500">
              {rows.length} lot{rows.length === 1 ? "" : "s"} · available {[...totals.entries()].map(([u, q]) => `${fmtQty(q)} ${u}`).join(" · ")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function StatusChip({ href, label, count, on, status }: { href: string; label: string; count: number; on: boolean; status?: string }) {
  const dot = status === "RELEASED" ? "bg-emerald-500" : status === "QUARANTINE" ? "bg-amber-500" : status === "ON_HOLD" ? "bg-slate-500"
    : status === "REJECTED" || status === "EXPIRED" ? "bg-rose-500" : status === "CONSUMED" ? "bg-slate-300" : "bg-indigo-500";
  return (
    <Link href={href} aria-current={on ? "true" : undefined}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
        on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-200 hover:bg-slate-50",
      )}>
      {status && <span className={cn("h-1.5 w-1.5 rounded-full", dot)} aria-hidden />}
      {label}
      <span className={cn("tabular-nums", on ? "text-indigo-100" : "text-slate-400")}>{count}</span>
    </Link>
  );
}

function PendingList({ title, icon, items, empty }: {
  title: string; icon: React.ReactNode; empty: string;
  items: { key: string; href: string; title: string; sub: string; qty: string; warn?: boolean }[];
}) {
  return (
    <div>
      <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700">{icon}{title}<span className="ml-auto tabular-nums text-slate-400">{items.length}</span></h4>
      {items.length === 0 ? <p className="text-xs text-slate-400">{empty}</p> : (
        <ul className="space-y-1">
          {items.slice(0, 6).map((i) => (
            <li key={i.key}>
              <Link href={i.href} className="flex items-start justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">
                <span className="min-w-0">
                  <span className="block truncate text-xs font-medium text-indigo-700">{i.title}</span>
                  <span className="block truncate text-[11px] text-slate-500">{i.sub}</span>
                </span>
                <span className={cn("shrink-0 text-[11px] font-semibold tabular-nums", i.warn ? "text-rose-700" : "text-amber-700")}>{i.qty}</span>
              </Link>
            </li>
          ))}
          {items.length > 6 && <li className="px-2 text-[11px] text-slate-400">and {items.length - 6} more</li>}
        </ul>
      )}
    </div>
  );
}
