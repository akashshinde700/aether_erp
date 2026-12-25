import {
  AlertTriangle, ArrowLeftRight, BarChart3, Boxes, ClipboardList, Hash, Layers, Lightbulb, Package, PackageCheck,
  PackageOpen, PackageX, Snowflake, Tags, Truck, Warehouse,
} from "lucide-react";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate, fmtQty } from "@/lib/format";
import { LinkButton } from "@/components/ui";
import {
  AttentionList, BarList, DashHeader, KpiCard, KpiGrid, MiniList, MiniRight, Panel, QuickLinks, fmtInr0, fmtInrCompact, only,
  type AttentionItem, type QuickLink,
} from "@/components/dash";
import { SERIES, TrendChart } from "@/components/charts";
import { loadInventoryDashboard, NON_MOVING_DAYS } from "@/lib/dashboards/inventory";

export const dynamic = "force-dynamic";

const ic = "h-4 w-4";
const pi = "h-3.5 w-3.5";

/** Mapsoft-style inventory dashboard: stock value, reorder signals, movements and slow stock. */
export default async function InventoryDashboardPage() {
  const user = await requirePageAccess("stock");
  const role = user.role;
  const r = (m: string) => can(role, m, "read");
  const w = (m: string) => can(role, m, "write");
  const d = await loadInventoryDashboard(user);
  const { kpi, attention: a } = d;
  const reorderHref = r("purchase-orders") ? "/purchase-suggestions" : "/stock";

  const attention = only<AttentionItem>([
    { title: "Items at or below minimum", sub: "Reorder before production runs short", count: a.low, icon: <Lightbulb className={ic} />, tone: "orange", href: reorderHref },
    { title: "Negative stock", sub: "More issued than received — check postings", count: a.negative, icon: <PackageX className={ic} />, tone: "red", href: "/stock" },
    r("grn") && { title: "GRNs pending QC", sub: "Received goods not yet accepted into stock", count: a.grnPending, icon: <PackageCheck className={ic} />, tone: "blue", href: "/grn" },
    r("issue-slips") && { title: "Issue slips not consumed", sub: "Material issued to the floor, not yet closed", count: a.slipsOpen, icon: <ClipboardList className={ic} />, tone: "violet", href: "/issue-slips" },
    r("delivery-challans") && { title: "Returnable challans out", sub: a.dcOverdue ? `${a.dcOverdue} past the expected return date` : "None overdue", count: a.dcOut, icon: <Truck className={ic} />, tone: "pink", href: "/delivery-challans" },
    r("customer-material") && { title: "Customer material on hand", sub: "Party-owned lines held in our premises", count: a.cmLines, icon: <PackageOpen className={ic} />, tone: "teal", href: "/customer-material" },
    { title: "Items without an HSN code", sub: "Needed on invoices and e-way bills", count: a.noHsn, icon: <Hash className={ic} />, tone: "amber", href: r("hsn-approvals") ? "/hsn-approvals" : "/items" },
  ]);

  const quick = only<QuickLink>([
    { href: "/stock", label: "Stock ledger", icon: <Boxes className={ic} /> },
    w("stock-entries") && { href: "/stock-entries/new", label: "New stock entry", icon: <ArrowLeftRight className={ic} /> },
    w("issue-slips") && { href: "/issue-slips/new", label: "New issue slip", icon: <ClipboardList className={ic} /> },
    w("grn") && { href: "/grn/new", label: "New goods receipt", icon: <PackageCheck className={ic} /> },
    w("delivery-challans") && { href: "/delivery-challans/new", label: "New delivery challan", icon: <Truck className={ic} /> },
    r("items") && { href: "/items", label: "Items", icon: <Package className={ic} /> },
    r("warehouses") && { href: "/warehouses", label: "Warehouses", icon: <Warehouse className={ic} /> },
    r("purchase-orders") && { href: "/purchase-suggestions", label: "Purchase suggestions", icon: <Lightbulb className={ic} /> },
    r("customer-material") && { href: "/customer-material", label: "Customer material", icon: <PackageOpen className={ic} /> },
    r("analytics-inventory") && { href: "/analytics/inventory", label: "Inventory analytics", icon: <BarChart3 className={ic} /> },
  ]);

  return (
    <div>
      <DashHeader title="Inventory dashboard" subtitle="Stock value, reorder signals, movements and slow-moving stock"
        actions={<LinkButton href="/stock" label="Stock ledger" variant="secondary" />} />

      <KpiGrid>
        <KpiCard label="Stock value" value={fmtInrCompact(kpi.totalValue)} tone="blue" icon={<Boxes className={ic} />}
          sub={`${kpi.stockedItems} items in stock · weighted GRN cost`} href="/stock" />
        <KpiCard label="Low stock" value={kpi.low} tone={kpi.low ? "orange" : "green"} icon={<Lightbulb className={ic} />}
          sub="At or below minimum level" href={reorderHref} />
        <KpiCard label="Out of stock" value={kpi.outOfStock} tone={kpi.outOfStock ? "red" : "green"} icon={<PackageX className={ic} />}
          sub="Stocked items with nothing on hand" href="/stock" />
        <KpiCard label={`Non-moving (${NON_MOVING_DAYS} days)`} value={fmtInrCompact(kpi.nonMovingValue)} tone="slate" icon={<Snowflake className={ic} />}
          sub={`${kpi.nonMovingCount} items not issued in ${NON_MOVING_DAYS} days`} href="#non-moving" />
      </KpiGrid>

      <div className="mt-5 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Panel title="Needs attention" icon={<AlertTriangle className={pi} />} tone="orange">
          <AttentionList items={attention} />
        </Panel>
        <Panel title="Stock in vs out — last 12 months" icon={<ArrowLeftRight className={pi} />} className="xl:col-span-2" bodyClassName="p-4">
          <TrendChart data={d.trend} valueFmt={fmtInrCompact} title="Value of stock received and issued per month"
            series={[{ label: "Stock in (value)", color: SERIES.positive }, { label: "Stock out (value)", color: SERIES.warn }]} />
          <p className="mt-2 text-[11px] text-slate-400">Quantities valued at each month&apos;s month-end weighted-average GRN cost (historical rate), so different units add up and later price changes do not rewrite past months.</p>
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Stock value by warehouse" icon={<Warehouse className={pi} />} tone="teal" viewAllHref="/stock">
          <BarList empty="No stock on hand."
            rows={d.byWarehouse.map((wh) => ({ label: `${wh.code} · ${wh.name}`, value: wh.value, right: fmtInrCompact(wh.value), count: wh.items, href: `/stock?warehouseId=${wh.id}` }))} />
          <p className="px-3 pb-2 text-[11px] text-slate-400">Count = items held in the warehouse</p>
        </Panel>
        <Panel title="Stock value by category" icon={<Tags className={pi} />} tone="violet">
          <BarList empty="No stock on hand."
            rows={d.byCategory.map((c) => ({ label: c.label, value: c.value, right: fmtInrCompact(c.value), count: c.count }))} />
        </Panel>
        <Panel title="Stock value by item type" icon={<Layers className={pi} />}>
          <BarList empty="No stock on hand."
            rows={d.byType.map((t) => ({ label: t.label, value: t.value, right: fmtInrCompact(t.value), count: t.count }))} />
        </Panel>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Panel title="Reorder list" icon={<Lightbulb className={pi} />} tone="orange" viewAllHref={reorderHref}>
          <MiniList empty="Every item is above its minimum level." items={d.low.map((i) => ({
            key: i.id, href: `/stock?itemId=${i.id}`, icon: <Package className={ic} />,
            title: `${i.code} · ${i.name}`,
            sub: `On hand ${fmtQty(i.qty)} / min ${fmtQty(i.minStock)} ${i.uom}`.trim(),
            subTone: i.qty <= 0 ? "red" : "normal",
            right: <MiniRight value={`Order ${fmtQty(i.suggested)}`} sub={i.uom || undefined} />,
          }))} />
        </Panel>
        <section id="non-moving" className="scroll-mt-4">
          <Panel title={`Non-moving stock (${NON_MOVING_DAYS}+ days)`} icon={<Snowflake className={pi} />} tone="slate" className="h-full">
            <MiniList empty="All stock on hand moved recently." items={d.nonMoving.map((i) => ({
              key: i.id, href: `/stock?itemId=${i.id}`, icon: <Snowflake className={ic} />,
              title: `${i.code} · ${i.name}`,
              sub: `${fmtQty(i.qty)} ${i.uom} · ${i.lastOut ? `last issued ${fmtDate(i.lastOut)}` : "never issued"}`,
              right: <MiniRight value={fmtInr0(i.value)} />,
            }))} />
          </Panel>
        </section>
        <Panel title="Recent stock movements" icon={<ArrowLeftRight className={pi} />} tone="green" viewAllHref="/stock">
          <MiniList empty="No stock movements yet." items={d.recent.map((m) => {
            const qtyIn = Number(m.qtyIn);
            const qtyOut = Number(m.qtyOut);
            return {
              key: m.id, href: `/stock?itemId=${m.item.id}`, icon: <ArrowLeftRight className={ic} />,
              title: `${m.item.code} · ${m.item.name}`,
              sub: `${m.refType.replace(/_/g, " ")}${m.refNo ? ` ${m.refNo}` : ""} · ${m.warehouse.code} · ${fmtDate(m.date)}`,
              right: <MiniRight value={qtyIn > 0 ? `+${fmtQty(qtyIn)}` : `−${fmtQty(qtyOut)}`} tone={qtyIn > 0 ? "green" : "red"} />,
            };
          })} />
        </Panel>
      </div>

      <QuickLinks title="Quick actions" links={quick} />
    </div>
  );
}
