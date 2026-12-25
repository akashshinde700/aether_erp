import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import type { Prisma } from "@prisma/client";
import {
  AlertTriangle, ArrowLeft, Boxes, Calculator, ChevronRight, ClipboardCheck, FileText, Layers, NotebookPen, Pencil, Plus, Ruler, Send, Tag,
  Truck, Warehouse as WarehouseIcon,
} from "lucide-react";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { Badge, cn } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtDate, fmtMoney, fmtQty } from "@/lib/format";
import { isHsnApprover } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { STAGE_LABELS, type QualityStageKey } from "@/lib/qualityTemplates";
import { InfoCard, InfoRows, KpiCard, MiniTable, TabNav, type MiniRow } from "@/components/party/party360";
import type { Allow } from "@/components/party/party360Data";
import { isManufacturedType, itemTypeLabel } from "@/components/item/itemFormValues";
import { itemActionLinks, itemRelatedLinks, qualityTemplateLinks, refLabel, routingNote, stockRefHref, trackingBadges } from "./_links";

export const dynamic = "force-dynamic";

type Tab = "overview" | "stock" | "rates" | "bom";
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const RATE_SOURCE: Record<string, string> = { CREATE: "Item created", MANUAL: "Edited", GRN: "Goods receipt", JOBWORK: "Job work" };

/** Run the query only when the viewer may see it (typed empty list otherwise). */
function when<T>(allowed: boolean, query: () => Promise<T[]>): Promise<T[]> {
  return allowed ? query() : Promise.resolve([]);
}

export default async function ItemDetail({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const me = await requirePageAccess("items");
  const { id } = await params;
  const sp = await searchParams;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const item = await prisma.item.findUnique({
    where: { id: recordId },
    include: {
      uom: true, category: true,
      preferredVendor: { select: { id: true, code: true, name: true, city: true, isActive: true } },
    },
  });
  if (!item) notFound();

  const perm = {
    write: can(me.role, "items", "write"),
    stock: can(me.role, "stock", "read"),
    bomRead: can(me.role, "boms", "read"),
    bomWrite: can(me.role, "boms", "write"),
    grn: can(me.role, "grn", "read"),
    invoices: can(me.role, "invoices", "read"),
    quote: can(me.role, "quotations", "write"),
    parties: can(me.role, "parties", "read"),
    tools: can(me.role, "tools", "read"),
    hsnQueue: can(me.role, "hsn-approvals", "read"),
    qualityTemplates: can(me.role, "quality-templates", "read"),
  };
  const allow: Allow = (module, action = "read") => can(me.role, module, action);
  const itemId = item.id;
  const manufactured = isManufacturedType(item.type);
  // Round-2 modules: RFQ / vendor prices, routing, lot trace and tracking badges, quality templates.
  const actionLinks = itemActionLinks(item, allow);
  const relatedLinks = itemRelatedLinks(item, allow);
  const badges = trackingBadges(item, allow);
  const seeRouting = relatedLinks.some((l) => l.key === "routing");

  const [byWarehouse, warehouses, ledger, ledgerCount, rateHistory, openHsn, boms, usedIn, purchases, sales, templates, routingGroups] = await Promise.all([
    prisma.stockLedger.groupBy({ by: ["warehouseId"], where: { itemId }, _sum: { qtyIn: true, qtyOut: true }, _max: { date: true } }),
    prisma.warehouse.findMany({ select: { id: true, code: true, name: true, isActive: true } }),
    when(perm.stock, () => prisma.stockLedger.findMany({
      where: { itemId }, orderBy: [{ date: "desc" }, { id: "desc" }], take: 30,
      include: { warehouse: { select: { code: true, name: true } } },
    })),
    perm.stock ? prisma.stockLedger.count({ where: { itemId } }) : Promise.resolve(0),
    prisma.itemRateHistory.findMany({ where: { itemId }, orderBy: { id: "desc" }, take: 25 }),
    prisma.hsnTask.findFirst({ where: { itemId, status: { in: ["PENDING", "SUBMITTED"] } }, orderBy: { id: "desc" } }),
    when(perm.bomRead, () => prisma.bom.findMany({
      where: { finishedItemId: itemId }, orderBy: [{ isActive: "desc" }, { code: "asc" }],
      select: { id: true, code: true, name: true, revision: true, isActive: true, bomType: true, updatedAt: true, _count: { select: { items: true } } },
    })),
    when(perm.bomRead, () => prisma.bomItem.findMany({
      where: { itemId }, orderBy: [{ bomId: "asc" }, { sequence: "asc" }], take: 100,
      select: {
        id: true, qty: true, scrapPct: true, uom: { select: { code: true } },
        bom: { select: { id: true, code: true, name: true, revision: true, isActive: true, finishedItem: { select: { id: true, code: true, name: true } } } },
      },
    })),
    when(perm.grn, () => prisma.grnLine.findMany({
      where: { itemId, grn: { status: { not: "CANCELLED" } } }, orderBy: [{ grn: { date: "desc" } }, { id: "desc" }], take: 10,
      select: {
        id: true, qty: true, qtyAccepted: true, qtyRejected: true, rate: true,
        grn: { select: { id: true, number: true, date: true, status: true, party: { select: { id: true, name: true } } } },
      },
    })),
    when(perm.invoices, () => prisma.salesInvoiceLine.findMany({
      where: { itemId, invoice: { status: { notIn: ["DRAFT", "CANCELLED"] } } }, orderBy: [{ invoice: { date: "desc" } }, { id: "desc" }], take: 10,
      select: { id: true, qty: true, rate: true, invoice: { select: { id: true, number: true, date: true, party: { select: { id: true, name: true } } } } },
    })),
    when(perm.qualityTemplates, () => prisma.qualityTemplate.findMany({
      where: { isActive: true, OR: [{ itemId }, ...(item.categoryId ? [{ categoryId: item.categoryId }] : [])] },
      orderBy: [{ stage: "asc" }, { code: "asc" }], take: 50,
      select: { id: true, code: true, name: true, stage: true, itemId: true, categoryId: true, revision: true },
    })),
    // Active operations per route (default route = bomId null), as the routing page counts them.
    seeRouting
      ? prisma.routingOperation.groupBy({ by: ["bomId"], where: { itemId, isActive: true }, _count: { _all: true } })
      : Promise.resolve([] as { bomId: number | null; _count: { _all: number } }[]),
  ]);
  const quality = qualityTemplateLinks(item, templates, allow);
  const routingInfo = routingNote(routingGroups.map((g) => ({ bomId: g.bomId, count: g._count._all })));

  const userIds = [...new Set([...rateHistory.map((r) => r.changedById), openHsn?.requestedById].filter((v): v is number => typeof v === "number"))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const userName = new Map(users.map((u) => [u.id, u.name]));

  // ── stock ──
  const whName = new Map(warehouses.map((w) => [w.id, w]));
  const stockRows = byWarehouse
    .map((g) => {
      const qin = Number(g._sum.qtyIn ?? 0);
      const qout = Number(g._sum.qtyOut ?? 0);
      return { warehouseId: g.warehouseId, wh: whName.get(g.warehouseId), qin: r3(qin), qout: r3(qout), balance: r3(qin - qout), last: g._max.date };
    })
    .sort((a, b) => b.balance - a.balance);
  const stock = r3(stockRows.reduce((s, r) => s + r.balance, 0));
  const uom = item.uom?.code ?? "";
  const minStock = Number(item.minStock ?? 0);
  const maxStock = num(item.maxStock);
  const reorderQty = num(item.reorderQty);
  const isService = item.type === "SERVICE";
  const stockState = isService ? "na" : stock <= 0 ? "out" : minStock > 0 && stock < minStock ? "low" : "ok";
  const suggestOrder = stockState === "out" || stockState === "low"
    ? r3(Math.max(reorderQty ?? 0, (maxStock ?? minStock) - stock, 0))
    : 0;

  // ── rates ──
  const purchaseRate = num(item.purchaseRate);
  const saleRate = num(item.saleRate);
  const standardCost = num(item.standardCost);
  const valuationRate = standardCost ?? purchaseRate ?? 0;
  const margin = purchaseRate !== null && saleRate !== null && saleRate > 0 ? (saleRate - purchaseRate) / saleRate : null;
  const lastPurchase = purchases[0];
  const lastSale = sales[0];

  const approver = isHsnApprover({ role: me.role, canApproveHsn: me.canApproveHsn ?? false });
  const proposer = openHsn?.requestedById ? userName.get(openHsn.requestedById) : null;
  const bomCount = boms.length;
  const activeBoms = boms.filter((b) => b.isActive).length;

  // ── tabs ──
  const available: Tab[] = ["overview", ...(perm.stock && !isService ? (["stock"] as Tab[]) : []), "rates", ...(perm.bomRead ? (["bom"] as Tab[]) : [])];
  const tabParam = Array.isArray(sp.tab) ? sp.tab[0] : sp.tab;
  const tab: Tab = available.includes(tabParam as Tab) ? (tabParam as Tab) : "overview";
  const base = `/items/${item.id}`;
  const tabs = available.map((t) => ({
    key: t,
    label: { overview: "Overview", stock: "Stock & movements", rates: "Rates & history", bom: "Bill of materials" }[t],
    count: t === "stock" ? stockRows.filter((r) => Math.abs(r.balance) > 0.0005).length : t === "bom" ? bomCount + usedIn.length : undefined,
  }));

  const actionCls = "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium";
  const primaryCls = cn(actionCls, "bg-indigo-600 text-white hover:bg-indigo-700");
  const secondaryCls = cn(actionCls, "bg-white text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50");
  const stockTone = stockState === "out" ? "rose" : stockState === "low" ? "amber" : "slate";

  return (
    <div className="space-y-5">
      {/* ── header ── */}
      <div>
        <Link href={`/items?type=${item.type}`} className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-indigo-700">
          <ArrowLeft className="h-3.5 w-3.5" />Items
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-slate-900">{item.code} · {item.name}</h1>
            {(item.partNo || item.drawingNo || item.brand || item.description) && (
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                {([
                  item.partNo ? <>P/N <b className="font-medium text-slate-700">{item.partNo}</b></> : null,
                  item.drawingNo ? <>Drawing <b className="font-medium text-slate-700">{item.drawingNo}</b></> : null,
                  item.brand ? <>Make <b className="font-medium text-slate-700">{item.brand}</b></> : null,
                  item.description ? <span className="inline-block max-w-xl truncate align-bottom" title={item.description}>{item.description}</span> : null,
                ].filter(Boolean) as ReactNode[]).map((node, i) => <span key={i}>{i > 0 && <span className="mr-2 text-slate-300">·</span>}{node}</span>)}
              </div>
            )}
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Badge status={item.type === "FINISHED" ? "CONFIRMED" : "PLAIN"} label={itemTypeLabel(item.type)} />
              {item.category && <Badge status="PLAIN" label={item.category.name} />}
              <Badge status={item.isActive ? "ACTIVE" : "INACTIVE"} label={item.isActive ? "Active" : "Inactive"} />
              {!item.hsnCode && <Badge status="OVERDUE" label="HSN missing" />}
              {item.qcRequired && <Badge status="PENDING" label="QC on receipt" />}
              {badges.map((b) => (b.href
                ? <Link key={b.key} href={b.href} title="Lot and serial tracking settings" className="rounded-full focus-visible:outline-2 focus-visible:outline-indigo-500"><Badge status="CONFIRMED" label={b.label} /></Link>
                : <Badge key={b.key} status="CONFIRMED" label={b.label} />))}
              {stockState === "low" && <Badge status="OVERDUE" label="Below min stock" />}
              {stockState === "out" && <Badge status="OVERDUE" label="Out of stock" />}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {perm.tools && <Link href="/tools/metal-calculator" className={secondaryCls}><Calculator className="h-4 w-4" />Metal calculator</Link>}
            {perm.quote && <Link href={`/quotations/new?itemId=${item.id}`} className={secondaryCls}><FileText className="h-4 w-4" />Quote this item</Link>}
            {actionLinks.map((l) => <Link key={l.key} href={l.href} className={secondaryCls}><Send className="h-4 w-4" aria-hidden="true" />{l.label}</Link>)}
            {perm.bomRead && bomCount > 0 && <Link href={`/boms?itemId=${item.id}`} className={secondaryCls}><Layers className="h-4 w-4" />View BOMs ({bomCount})</Link>}
            {perm.bomWrite && manufactured && (
              <Link href={`/boms/new?itemId=${item.id}`} className={bomCount > 0 ? secondaryCls : primaryCls}><Plus className="h-4 w-4" />Create BOM</Link>
            )}
            {perm.write && <Link href={`${base}/edit`} className={primaryCls}><Pencil className="h-4 w-4" />Edit item</Link>}
          </div>
        </div>
        {relatedLinks.length > 0 && (
          <nav aria-label="Related records" className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="text-slate-400">Also see</span>
            {relatedLinks.map((l) => (
              <Link key={l.key} href={l.href} className="inline-flex items-center gap-0.5 font-medium text-indigo-700 hover:underline">
                {l.label}
                {l.key === "routing" && <span className="font-normal text-slate-400">&nbsp;({routingInfo})</span>}
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
              </Link>
            ))}
          </nav>
        )}
      </div>

      {/* ── HSN workflow ── */}
      {openHsn?.status === "SUBMITTED" && openHsn.hsn && (
        <div className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
          HSN <b>{openHsn.hsn}</b> proposed{proposer ? <> by <b>{proposer}</b></> : null} — the item keeps <b>{item.hsnCode ?? "no code"}</b> until an approver accepts it on the{" "}
          {perm.hsnQueue ? <Link href="/hsn-approvals" className="font-semibold underline">HSN Approvals</Link> : "HSN Approvals"} screen.
        </div>
      )}
      {openHsn?.status === "PENDING" && (
        <div className="flex items-start gap-2 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            HSN code requested ({openHsn.urgency === "URGENT" ? <b>urgent</b> : "optional"}) on {fmtDate(openHsn.requestedAt)} — reminder due {fmtDate(openHsn.dueAt)}.
            {" "}{perm.write ? <>{approver ? "You can enter it directly in " : "Propose it from "}<Link href={`${base}/edit`} className="font-semibold underline">Edit item</Link>{approver ? "." : " — an approver then accepts it."}</> : "Ask a store or purchase user to add it."}
          </span>
        </div>
      )}

      {/* ── KPIs ── */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <KpiCard label="Current stock" tone={stockTone}
          value={isService ? "—" : <>{fmtQty(stock)} <span className="text-xs font-medium text-slate-400">{uom}</span></>}
          sub={isService ? "services are not stocked" : minStock > 0 || maxStock ? `min ${fmtQty(minStock)}${maxStock ? ` · max ${fmtQty(maxStock)}` : ""}` : "no min stock set"}
          bar={!isService && maxStock && maxStock > 0 ? { pct: Math.max(0, stock) / maxStock, tone: stockState === "ok" ? "emerald" : stockState === "low" ? "amber" : "rose" } : undefined}
          href={perm.stock && !isService ? `${base}?tab=stock` : undefined} />
        <KpiCard label="Stock value" value={isService || valuationRate <= 0 ? "—" : fmtMoney(Math.max(0, stock) * valuationRate)}
          sub={valuationRate > 0 ? `at ${standardCost !== null ? "standard cost" : "purchase rate"} ${fmtMoney(valuationRate)}` : "set a purchase rate or standard cost"} />
        <KpiCard label="Purchase rate" value={purchaseRate !== null ? fmtMoney(purchaseRate) : "—"}
          sub={lastPurchase?.rate != null ? `last GRN ${fmtMoney(Number(lastPurchase.rate))} on ${fmtDate(lastPurchase.grn.date)}` : perm.grn ? "no receipts yet" : undefined}
          href={`${base}?tab=rates`} />
        <KpiCard label="Sale rate" value={saleRate !== null ? fmtMoney(saleRate) : "—"} tone={margin !== null && margin < 0 ? "rose" : "slate"}
          sub={margin !== null ? `margin ${(margin * 100).toFixed(1)}%${lastSale ? ` · last ${fmtMoney(Number(lastSale.rate))}` : ""}` : lastSale ? `last sold at ${fmtMoney(Number(lastSale.rate))}` : undefined}
          href={`${base}?tab=rates`} />
        <KpiCard label="Reorder" tone={suggestOrder > 0 ? "amber" : "slate"}
          value={isService ? "—" : suggestOrder > 0 ? <>{fmtQty(suggestOrder)} <span className="text-xs font-medium text-slate-400">{uom}</span></> : "Not needed"}
          sub={[reorderQty ? `reorder qty ${fmtQty(reorderQty)}` : null, item.leadTimeDays ? `lead time ${item.leadTimeDays} days` : null].filter(Boolean).join(" · ") || "set reorder qty / lead time in Edit"} />
        {perm.bomRead ? (
          <KpiCard label={manufactured ? "Bills of material" : "Used in BOMs"} tone="indigo"
            value={manufactured ? bomCount : new Set(usedIn.map((u) => u.bom.id)).size}
            sub={manufactured ? (bomCount ? `${activeBoms} active${usedIn.length ? ` · used in ${new Set(usedIn.map((u) => u.bom.id)).size}` : ""}` : "no BOM yet") : usedIn.length ? "as a component" : "not used in any BOM"}
            href={`${base}?tab=bom`} />
        ) : (
          <KpiCard label="GST" value={`${Number(item.gstRate)}%`} sub={item.hsnCode ? `HSN ${item.hsnCode}` : "HSN missing"} />
        )}
      </div>

      <div>
        <TabNav tabs={tabs} active={tab} base={base} label="Item sections" />
        {tab === "overview" && (
          <Overview item={item} perm={perm} stockRows={stockRows} uom={uom} suppliers={recentSuppliers(purchases)} margin={margin} hsnOpen={openHsn?.status ?? null}
            quality={perm.qualityTemplates && !isService ? quality : null} />
        )}
        {tab === "stock" && <StockTab stockRows={stockRows} ledger={ledger} ledgerCount={ledgerCount} uom={uom} allow={allow} />}
        {tab === "rates" && <RatesTab rateHistory={rateHistory} userName={userName} purchases={purchases} sales={sales} perm={perm} />}
        {tab === "bom" && <BomTab itemId={item.id} boms={boms} usedIn={usedIn} canCreate={perm.bomWrite && manufactured} manufactured={manufactured} />}
      </div>
      {/* Round 3 · A2: who changed the item master and what (rates, HSN, tracking, vendors) */}
      {tab === "overview" && <AuditHistory entity="Item" id={item.id} defaultOpen={false} />}
    </div>
  );
}

/* ───────────────────────── tabs ───────────────────────── */

type Perm = { write: boolean; stock: boolean; parties: boolean; grn: boolean; invoices: boolean };
type StockRow = { warehouseId: number; wh?: { code: string; name: string; isActive: boolean }; qin: number; qout: number; balance: number; last: Date | null };
type ItemWithRelations = Prisma.ItemGetPayload<{
  include: { uom: true; category: true; preferredVendor: { select: { id: true; code: true; name: true; city: true; isActive: true } } };
}>;
type Supplier = { id: number; name: string; rate: number | null; date: Date; grns: number };

/** Distinct suppliers of the latest GRN lines, most recent first (rate = their latest rate). */
function recentSuppliers(lines: PurchaseRow[]): Supplier[] {
  const out = new Map<number, Supplier>();
  for (const l of lines) {
    const cur = out.get(l.grn.party.id);
    if (cur) cur.grns += 1;
    else out.set(l.grn.party.id, { id: l.grn.party.id, name: l.grn.party.name, rate: l.rate == null ? null : Number(l.rate), date: l.grn.date, grns: 1 });
  }
  return [...out.values()];
}

function yesNo(v: boolean) {
  return v ? "Yes" : "No";
}

type QualityLinks = ReturnType<typeof qualityTemplateLinks>;

function Overview({ item, perm, stockRows, uom, suppliers, margin, hsnOpen, quality }: {
  item: ItemWithRelations; perm: Perm; stockRows: StockRow[]; uom: string; suppliers: Supplier[]; margin: number | null; hsnOpen: string | null;
  /** Null when the viewer cannot read quality templates. */
  quality: QualityLinks | null;
}) {
  const alt = item.altUom && item.altFactor ? `1 ${uom || "unit"} = ${fmtQty(Number(item.altFactor))} ${item.altUom}` : null;
  const pv = item.preferredVendor;
  const shownStock = stockRows.filter((r) => Math.abs(r.balance) > 0.0005);
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <InfoCard title="Specification" icon={<Ruler className="h-4 w-4" />}>
        <InfoRows rows={[
          ["Type", itemTypeLabel(item.type)],
          ["Category", item.category?.name ?? ""],
          ["Material / grade", item.metal ?? ""],
          ["Shape", item.shape ?? ""],
          ["Size", item.size ?? ""],
          ["Weight per piece", item.weightKg != null && Number(item.weightKg) > 0 ? `${fmtQty(Number(item.weightKg))} kg` : ""],
          ["Part no.", item.partNo ?? ""],
          ["Drawing no.", item.drawingNo ?? ""],
          ["Make / brand", item.brand ?? ""],
          ["Barcode", item.barcode ? <span className="font-mono">{item.barcode}</span> : ""],
        ]} />
      </InfoCard>

      <InfoCard title="Tax & pricing" icon={<Tag className="h-4 w-4" />}>
        <InfoRows keepEmpty rows={[
          ["HSN code", item.hsnCode
            ? <span className="font-mono">{item.hsnCode}</span>
            : <span className="font-medium text-amber-600">Missing{hsnOpen ? " · request open" : ""}</span>],
          ["GST rate", `${Number(item.gstRate)}%`],
          ["Purchase rate", item.purchaseRate != null ? fmtMoney(Number(item.purchaseRate)) : ""],
          ["Sale rate", item.saleRate != null ? fmtMoney(Number(item.saleRate)) : ""],
          ["Margin on sale", margin !== null ? <span className={cn(margin < 0 && "text-rose-600")}>{(margin * 100).toFixed(1)}%</span> : ""],
          ["Standard cost", item.standardCost != null ? fmtMoney(Number(item.standardCost)) : ""],
          ["MRP", item.mrp != null ? fmtMoney(Number(item.mrp)) : ""],
        ]} />
      </InfoCard>

      <InfoCard title="Stock policy" icon={<Boxes className="h-4 w-4" />}>
        <InfoRows rows={[
          ["Stock unit", item.uom ? `${item.uom.code} · ${item.uom.name}` : ""],
          ["Alternate unit", alt ?? ""],
          ["Min stock", item.type === "SERVICE" ? "" : `${fmtQty(Number(item.minStock ?? 0))} ${uom}`],
          ["Max stock", item.maxStock != null ? `${fmtQty(Number(item.maxStock))} ${uom}` : ""],
          ["Reorder qty", item.reorderQty != null ? `${fmtQty(Number(item.reorderQty))} ${uom}` : ""],
          ["Rack / bin", item.rack ?? ""],
          ["Lead time", item.leadTimeDays ? `${item.leadTimeDays} days` : ""],
          ["QC on receipt", yesNo(item.qcRequired)],
          ...(item.type === "SERVICE" ? [] : ([
            ["Lot / batch tracking", yesNo(item.lotTracked)],
            ["Serial numbers", yesNo(item.serialTracked)],
            ["Shelf life", item.shelfLifeDays ? `${item.shelfLifeDays} days` : ""],
          ] as [string, ReactNode][])),
        ]} />
      </InfoCard>

      <InfoCard title="Purchasing" icon={<Truck className="h-4 w-4" />}>
        <InfoRows keepEmpty rows={[
          ["Preferred vendor", pv
            ? (perm.parties
              ? <Link href={`/parties/${pv.id}`} className="text-indigo-700 hover:underline">{pv.name}</Link>
              : pv.name)
            : ""],
          ...(pv ? ([["Vendor code", <span key="c" className="font-mono text-xs">{pv.code}{pv.city ? ` · ${pv.city}` : ""}{!pv.isActive ? " · inactive" : ""}</span>]] as [string, ReactNode][]) : []),
        ]} />
        {perm.grn && suppliers.length > 0 && (
          <div className="mt-3 border-t border-slate-100 pt-2">
            <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-slate-400">Recently supplied by</div>
            <ul className="divide-y divide-slate-50 text-sm">
              {suppliers.map((v) => (
                <li key={v.id} className="flex items-baseline justify-between gap-2 py-1">
                  <span className="min-w-0 truncate">
                    {perm.parties ? <Link href={`/parties/${v.id}`} className="text-indigo-700 hover:underline">{v.name}</Link> : v.name}
                    {pv?.id === v.id && <span className="ml-1 text-[10px] font-semibold text-emerald-600">preferred</span>}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-slate-600">
                    {v.rate != null ? fmtMoney(v.rate) : "—"}<span className="text-slate-400"> · {fmtDate(v.date)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {!pv && perm.write && <p className="mt-2 text-xs text-slate-400">Set a preferred vendor in Edit item — purchase suggestions pick it up.</p>}
      </InfoCard>

      {perm.stock && item.type !== "SERVICE" && (
        <InfoCard title="Stock by warehouse" icon={<WarehouseIcon className="h-4 w-4" />}>
          {shownStock.length === 0 ? (
            <p className="text-sm text-slate-400">No stock in any warehouse.</p>
          ) : (
            <ul className="divide-y divide-slate-50 text-sm">
              {shownStock.map((r) => (
                <li key={r.warehouseId} className="flex items-baseline justify-between gap-2 py-1.5">
                  <span className="min-w-0 truncate text-slate-700">{r.wh?.name ?? `Warehouse #${r.warehouseId}`}{r.wh && !r.wh.isActive && <span className="text-[11px] text-slate-400"> · inactive</span>}</span>
                  <span className={cn("shrink-0 font-semibold tabular-nums", r.balance < 0 ? "text-rose-600" : "text-slate-900")}>{fmtQty(r.balance)} <span className="text-[10px] font-normal text-slate-400">{uom}</span></span>
                </li>
              ))}
            </ul>
          )}
        </InfoCard>
      )}

      {quality && (
        <InfoCard title="Quality inspection" icon={<ClipboardCheck className="h-4 w-4" />}
          actions={quality.create ? (
            <Link href={quality.create.href} className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline">
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />{quality.create.label}
            </Link>
          ) : undefined}>
          {quality.rows.length === 0 ? (
            <p className="text-sm text-slate-400">
              No active inspection template for this item{item.category ? ` or its category (${item.category.name})` : ""}.
              {quality.create ? " Add one so receipts and production are checked against it." : ""}
            </p>
          ) : (
            <ul className="divide-y divide-slate-50 text-sm">
              {quality.rows.map((t) => (
                <li key={t.key} className="flex items-baseline justify-between gap-2 py-1.5">
                  <Link href={t.href} className="min-w-0 truncate font-medium text-indigo-700 hover:underline">{t.label}</Link>
                  <span className="shrink-0 text-[11px] text-slate-500">
                    {STAGE_LABELS[t.stage as QualityStageKey] ?? t.stage} · {t.scope === "item" ? "this item" : "category"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </InfoCard>
      )}

      {/* Notes fill the rest of the last row (four cards always come first). */}
      <InfoCard title="Notes" icon={<NotebookPen className="h-4 w-4" />}
        className={["lg:col-span-3", "lg:col-span-2", ""][(4 + (perm.stock && item.type !== "SERVICE" ? 1 : 0) + (quality ? 1 : 0)) % 3]}>
        <InfoRows rows={[
          ["Description", item.description ? <span className="whitespace-pre-line font-normal">{item.description}</span> : ""],
          ["Internal remarks", item.remarks ? <span className="whitespace-pre-line font-normal">{item.remarks}</span> : ""],
          ["Last updated", fmtDate(item.updatedAt)],
        ]} />
      </InfoCard>
    </div>
  );
}

type LedgerRow = { id: number; date: Date; refType: string; refId: number | null; refNo: string | null; qtyIn: unknown; qtyOut: unknown; balance: unknown; notes: string | null; warehouse: { code: string; name: string } };

function StockTab({ stockRows, ledger, ledgerCount, uom, allow }: { stockRows: StockRow[]; ledger: LedgerRow[]; ledgerCount: number; uom: string; allow: Allow }) {
  const whRows: MiniRow[] = stockRows.map((r) => ({
    key: r.warehouseId,
    cells: [
      <span key="w">{r.wh?.name ?? `Warehouse #${r.warehouseId}`}{r.wh?.code && <span className="ml-1 font-mono text-[11px] text-slate-400">{r.wh.code}</span>}</span>,
      fmtQty(r.qin), fmtQty(r.qout),
      <b key="b" className={cn(r.balance < 0 && "text-rose-600")}>{fmtQty(r.balance)} {uom}</b>,
      r.last ? fmtDate(r.last) : "—",
    ],
  }));
  const moveRows: MiniRow[] = ledger.map((l) => {
    // Linked only when the viewer may open the document (e.g. service-call spares need service-calls read).
    const href = stockRefHref(l.refType, l.refId, allow);
    const ref = l.refNo ?? refLabel(l.refType);
    return {
      key: l.id,
      cells: [
        fmtDate(l.date),
        href ? <Link key="r" href={href} className="font-medium text-indigo-700 hover:underline">{ref}</Link> : <span key="r" className="font-medium text-slate-700">{ref}</span>,
        <span key="t" className="text-xs text-slate-500">{refLabel(l.refType)}</span>,
        l.warehouse.name,
        Number(l.qtyIn) ? <span key="i" className="text-emerald-600">{fmtQty(Number(l.qtyIn))}</span> : "",
        Number(l.qtyOut) ? <span key="o" className="text-rose-600">{fmtQty(Number(l.qtyOut))}</span> : "",
        <b key="bal">{fmtQty(Number(l.balance))}</b>,
      ],
    };
  });
  return (
    <div className="space-y-4">
      <MiniTable title="Stock by warehouse" columns={["Warehouse", "Total in", "Total out", "Balance", "Last movement"]} rows={whRows} right={[1, 2, 3]}
        emptyText="No stock has moved for this item yet." />
      <MiniTable title={ledgerCount > ledger.length ? `Recent movements (latest ${ledger.length} of ${ledgerCount})` : "Recent movements"}
        columns={["Date", "Reference", "Type", "Warehouse", "In", "Out", "Balance"]} rows={moveRows} right={[4, 5, 6]}
        emptyText="No stock movements yet — goods receipts, issues and dispatches appear here." />
    </div>
  );
}

type RateRow = { id: number; purchaseRate: unknown; saleRate: unknown; source: string; refNo: string | null; changedById: number | null; changedAt: Date };
type PurchaseRow = { id: number; qty: unknown; qtyAccepted: unknown; qtyRejected: unknown; rate: unknown; grn: { id: number; number: string; date: Date; status: string; party: { id: number; name: string } } };
type SaleRow = { id: number; qty: unknown; rate: unknown; invoice: { id: number; number: string; date: Date; party: { id: number; name: string } } };

function RatesTab({ rateHistory, userName, purchases, sales, perm }: {
  rateHistory: RateRow[]; userName: Map<number, string>; purchases: PurchaseRow[]; sales: SaleRow[]; perm: Perm;
}) {
  const money = (v: unknown) => (v === null || v === undefined ? "—" : fmtMoney(Number(v)));
  const histRows: MiniRow[] = rateHistory.map((r) => ({
    key: r.id,
    cells: [fmtDate(r.changedAt), RATE_SOURCE[r.source] ?? r.source, r.refNo ?? "—", (r.changedById && userName.get(r.changedById)) || "—", money(r.purchaseRate), money(r.saleRate)],
  }));
  const partyCell = (p: { id: number; name: string }) => (perm.parties ? <Link key="p" href={`/parties/${p.id}`} className="hover:text-indigo-700 hover:underline">{p.name}</Link> : p.name);
  const grnRows: MiniRow[] = purchases.map((l) => ({
    key: l.id, href: `/grn/${l.grn.id}`,
    cells: [l.grn.number, fmtDate(l.grn.date), partyCell(l.grn.party), fmtQty(Number(l.qty)), fmtQty(Number(l.qtyAccepted)),
      Number(l.qtyRejected) ? <span key="rj" className="text-rose-600">{fmtQty(Number(l.qtyRejected))}</span> : "—", money(l.rate)],
  }));
  const saleRows: MiniRow[] = sales.map((l) => ({
    key: l.id, href: `/invoices/${l.invoice.id}`,
    cells: [l.invoice.number, fmtDate(l.invoice.date), partyCell(l.invoice.party), fmtQty(Number(l.qty)), money(l.rate)],
  }));
  return (
    <div className="space-y-4">
      <MiniTable title="Rate history" columns={["Changed", "Source", "Ref", "By", "Purchase rate", "Sale rate"]} rows={histRows} right={[4, 5]}
        emptyText="No rate changes recorded yet." />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {perm.grn && (
          <MiniTable title="Last purchases" columns={["GRN", "Date", "Supplier", "Qty", "Accepted", "Rejected", "Rate"]} rows={grnRows} right={[3, 4, 5, 6]}
            emptyText="Not received on any GRN yet." />
        )}
        {perm.invoices && (
          <MiniTable title="Last sales" columns={["Invoice", "Date", "Customer", "Qty", "Rate"]} rows={saleRows} right={[3, 4]}
            emptyText="Not invoiced yet." />
        )}
      </div>
    </div>
  );
}

type BomRow = { id: number; code: string; name: string; revision: number; isActive: boolean; bomType: string; updatedAt: Date; _count: { items: number } };
type UsedRow = { id: number; qty: unknown; scrapPct: unknown; uom: { code: string } | null; bom: { id: number; code: string; name: string; revision: number; isActive: boolean; finishedItem: { id: number; code: string; name: string } } };

function BomTab({ itemId, boms, usedIn, canCreate, manufactured }: { itemId: number; boms: BomRow[]; usedIn: UsedRow[]; canCreate: boolean; manufactured: boolean }) {
  const bomRows: MiniRow[] = boms.map((b) => ({
    key: b.id, href: `/boms/${b.id}`,
    cells: [b.code, b.name, b.bomType === "KIT" ? "Kit" : "Manufacture", `Rev ${b.revision}`, b._count.items,
      <Badge key="s" status={b.isActive ? "ACTIVE" : "INACTIVE"} label={b.isActive ? "Active" : "Inactive"} />, fmtDate(b.updatedAt)],
  }));
  const usedRows: MiniRow[] = usedIn.map((u) => ({
    key: u.id, href: `/boms/${u.bom.id}`,
    cells: [u.bom.code,
      <Link key="f" href={`/items/${u.bom.finishedItem.id}`} className="hover:text-indigo-700 hover:underline">{u.bom.finishedItem.code} · {u.bom.finishedItem.name}</Link>,
      `${fmtQty(Number(u.qty))}${u.uom?.code ? ` ${u.uom.code}` : ""}`, Number(u.scrapPct) ? `${Number(u.scrapPct)}%` : "—", `Rev ${u.bom.revision}`,
      <Badge key="s" status={u.bom.isActive ? "ACTIVE" : "INACTIVE"} label={u.bom.isActive ? "Active" : "Inactive"} />],
  }));
  return (
    <div className="space-y-4">
      {(manufactured || boms.length > 0) && (
        <MiniTable title="Bills of material for this item" columns={["BOM", "Name", "Kind", "Revision", "Components", "Status", "Updated"]} rows={bomRows} right={[4]}
          emptyText={canCreate ? "No BOM yet — create one to plan production and material issue." : "No BOM defined for this item."}
          actions={<>
            {boms.length > 0 && <Link href={`/boms?itemId=${itemId}`} className="font-medium text-indigo-700 hover:underline">View in BOM list</Link>}
            {canCreate && <Link href={`/boms/new?itemId=${itemId}`} className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"><Plus className="h-3.5 w-3.5" />Create BOM</Link>}
          </>} />
      )}
      <MiniTable title="Used as a component in" columns={["BOM", "Finished item", "Qty per unit", "Scrap", "Revision", "Status"]} rows={usedRows} right={[2, 3]}
        emptyText="This item is not a component of any BOM." />
    </div>
  );
}
