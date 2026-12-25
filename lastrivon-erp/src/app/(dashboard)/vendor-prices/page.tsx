import Link from "next/link";
import { CalendarClock, MessagesSquare, Star, Tags } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { todayISO } from "@/lib/format";
import { PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { addDays, dayKey } from "@/lib/rfq";
import { listItemVendors } from "@/server/api/rfqs";
import { VendorPriceList, type VendorPriceRow } from "@/components/rfq/VendorPriceList";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function VendorPricesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("rfqs");
  const sp = await searchParams;
  const canWrite = can(user.role, "rfqs", "write");
  const today = todayISO();
  const [list, items, suppliers] = await Promise.all([
    listItemVendors(new URLSearchParams()),
    prisma.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, uom: { select: { code: true } } } }),
    prisma.party.findMany({ where: { isActive: true, type: { in: ["SUPPLIER", "BOTH"] } }, orderBy: { name: "asc" }, select: { id: true, code: true, name: true } }),
  ]);

  const rows: VendorPriceRow[] = list.map((r) => ({
    id: r.id,
    itemId: r.itemId,
    itemCode: r.item.code,
    itemName: r.item.name,
    uom: r.item.uom?.code ?? null,
    partyId: r.partyId,
    partyCode: r.party.code,
    partyName: r.party.name,
    vendorItemCode: r.vendorItemCode,
    lastRate: r.lastRate === null ? null : Number(r.lastRate),
    lastSource: r.lastSource,
    lastRefNo: r.lastRefNo,
    lastQuotedAt: dayKey(r.lastQuotedAt),
    leadTimeDays: r.leadTimeDays,
    moq: r.moq === null ? null : Number(r.moq),
    // Worked out from the item master (a stale row flag does not count) — see isPreferredVendor.
    preferred: r.preferred,
    isActive: r.isActive,
    validUntil: dayKey(r.validUntil),
    notes: r.notes,
  }));
  const active = rows.filter((r) => r.isActive);
  const stale = active.filter((r) => r.lastQuotedAt && r.lastQuotedAt < addDays(today, -180)).length;
  const expired = active.filter((r) => r.validUntil && r.validUntil < today).length;
  const itemsWithPrice = new Set(active.filter((r) => r.lastRate !== null).map((r) => r.itemId)).size;
  const preferredSet = new Set(active.filter((r) => r.preferred).map((r) => r.itemId)).size;
  // Suppliers that sit on an inactive row still need to show their name in the filter.
  const supplierOptions = [...suppliers];
  for (const r of rows) if (!supplierOptions.some((s) => s.id === r.partyId)) supplierOptions.push({ id: r.partyId, code: r.partyCode, name: r.partyName });

  return (
    <div>
      <PageHeader
        title="Vendor price list"
        subtitle="Last quoted / ordered price, lead time and minimum order per item and vendor — kept up to date by RFQ quotes and purchase orders"
        actions={<Link href="/rfqs" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"><MessagesSquare className="h-4 w-4" />RFQs</Link>}
      />
      <KpiGrid cols={4} className="mb-4">
        <KpiCard label="Items with a price" value={itemsWithPrice} sub={`${active.length} active vendor prices`} icon={<Tags className="h-4 w-4" />} tone="blue" />
        <KpiCard label="Preferred vendor set" value={preferredSet} sub="items with a preferred vendor here" icon={<Star className="h-4 w-4" />} tone="amber" />
        <KpiCard label="Price validity expired" value={expired} sub="ask for a fresh quote" icon={<CalendarClock className="h-4 w-4" />} tone={expired ? "red" : "slate"} />
        <KpiCard label="Older than 6 months" value={stale} sub={`last price before ${addDays(today, -180)}`} icon={<CalendarClock className="h-4 w-4" />} tone="slate" />
      </KpiGrid>
      <VendorPriceList
        rows={rows}
        items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, uom: i.uom?.code ?? null }))}
        suppliers={supplierOptions}
        canWrite={canWrite}
        today={today}
        initialQuery={first(sp.q) ?? ""}
      />
    </div>
  );
}
