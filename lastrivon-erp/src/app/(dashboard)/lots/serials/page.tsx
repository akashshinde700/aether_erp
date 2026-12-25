import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { businessDay } from "@/lib/format";
import { SERIAL_STATUSES, SERIAL_STATUS_LABEL, SOURCE_LABEL, type LotSourceName, type SerialStatusName } from "@/lib/lots";
import { DataTable } from "@/components/DataTable";
import { Card, PageHeader, cn } from "@/components/ui";
import { LotsTabs } from "@/components/lots/LotsTabs";
import { ExpiryChip, SerialStatusBadge } from "@/components/lots/LotBits";
import { listSerials } from "@/server/api/lots";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function hrefWith(sp: Search, patch: Record<string, string | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k in patch || v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) qs.append(k, one);
  }
  for (const [k, v] of Object.entries(patch)) if (v !== null && v !== "") qs.set(k, v);
  const s = qs.toString();
  return s ? `/lots/serials?${s}` : "/lots/serials";
}

export default async function SerialsPage({ searchParams }: { searchParams: Promise<Search> }) {
  await requirePageAccess("lots");
  const sp = await searchParams;
  const rawStatus = (first(sp.status) ?? "").toUpperCase();
  const status = (SERIAL_STATUSES as readonly string[]).includes(rawStatus) ? (rawStatus as SerialStatusName) : null;
  const itemId = posInt(first(sp.item));
  const lotId = posInt(first(sp.lot));
  const warranty = ["active", "expired"].includes(first(sp.warranty) ?? "") ? (first(sp.warranty) as string) : null;

  const [base, items, lot] = await Promise.all([
    listSerials({ itemId, lotId, warranty }),
    prisma.item.findMany({ where: { serialTracked: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
    lotId ? prisma.inventoryLot.findUnique({ where: { id: lotId }, select: { id: true, lotNo: true } }) : Promise.resolve(null),
  ]);
  const today = businessDay();
  const counts: Record<string, number> = {};
  for (const s of base) counts[s.status] = (counts[s.status] ?? 0) + 1;
  const list = status ? base.filter((s) => s.status === status) : base;
  const rows = list.map((s) => ({
    id: s.id,
    href: `/lots/trace?serialId=${s.id}`,
    serialNo: s.serialNo,
    itemCode: s.item.code,
    itemName: s.item.name,
    lotNo: s.lot?.lotNo ?? "-",
    statusCell: <SerialStatusBadge status={s.status} />,
    statusRaw: s.status,
    where: s.warehouse?.code ?? s.party?.name ?? "-",
    source: `${SOURCE_LABEL[s.sourceType as LotSourceName] ?? s.sourceType}${s.sourceNo && s.sourceNo !== "OPENING" ? ` · ${s.sourceNo}` : ""}`,
    dispatched: s.dispatchedAt,
    warrantyCell: s.warrantyUntil ? <ExpiryChip expiry={s.warrantyUntil} today={today} compact /> : "-",
    warrantyISO: s.warrantyUntil ? s.warrantyUntil.toISOString().slice(0, 10) : "",
    calls: s._count.serviceCalls,
  }));
  const filtered = !!(status || itemId || lotId || warranty);

  return (
    <div>
      <PageHeader title="Serial numbers" subtitle="Every serial-tracked unit: where it is, which lot it came from, who has it and its warranty" />
      <LotsTabs active="serials" />
      <div className="space-y-4">
        <Card>
          <form method="get" action="/lots/serials" className="flex flex-wrap items-end gap-2" role="search" aria-label="Filter serial numbers">
            {status && <input type="hidden" name="status" value={status} />}
            {lotId && <input type="hidden" name="lot" value={lotId} />}
            <label className="block min-w-[14rem] flex-1">
              <span className="mb-1 block text-[11px] font-medium text-slate-600">Item</span>
              <select name="item" defaultValue={itemId ? String(itemId) : ""} className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                <option value="">All serial-tracked items</option>
                {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
              </select>
            </label>
            <label className="block w-48">
              <span className="mb-1 block text-[11px] font-medium text-slate-600">Warranty</span>
              <select name="warranty" defaultValue={warranty ?? ""} className="w-full rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-indigo-500">
                <option value="">Any</option>
                <option value="active">Under warranty</option>
                <option value="expired">Warranty over</option>
              </select>
            </label>
            <button type="submit" className="rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">Apply</button>
            {filtered && <Link href="/lots/serials" className="pb-2 text-xs text-slate-500 underline hover:text-slate-700">Reset</Link>}
          </form>
          {lot && (
            <p className="mt-2 text-xs text-slate-600">
              Lot <Link href={`/lots/${lot.id}`} className="font-medium text-indigo-700 hover:underline">{lot.lotNo}</Link> only · <Link href={hrefWith(sp, { lot: null })} className="underline">show all lots</Link>
            </p>
          )}
          <nav aria-label="Serial status" className="mt-3 flex flex-wrap gap-1.5">
            <Chip href={hrefWith(sp, { status: null })} label="All" count={base.length} on={!status} />
            {SERIAL_STATUSES.filter((s) => s !== "RESERVED" || counts[s]).map((s) => (
              <Chip key={s} href={hrefWith(sp, { status: s })} label={SERIAL_STATUS_LABEL[s]} count={counts[s] ?? 0} on={status === s} />
            ))}
          </nav>
        </Card>
        <DataTable rows={rows} rowHrefKey="href" pageSize={25} exportName="serial-numbers"
          searchKeys={["serialNo", "itemCode", "itemName", "lotNo", "where", "source"]}
          searchPlaceholder="Search serial no, item, lot, customer"
          emptyText={filtered ? "No serial numbers match these filters." : "No serial numbers yet. They are created when lots of serial-tracked items are received or produced."}
          emptyAction={filtered ? { href: "/lots/serials", label: "Clear filters" } : { href: "/lots/settings", label: "Set up serial tracking" }}
          columns={[
            { key: "serialNo", label: "Serial no", type: "docnum" },
            { key: "itemCode", label: "Item", type: "strong" },
            { key: "itemName", label: "Description" },
            { key: "lotNo", label: "Lot" },
            { key: "statusCell", label: "Status", exportKey: "statusRaw" },
            { key: "where", label: "Store / customer" },
            { key: "source", label: "Source" },
            { key: "dispatched", label: "Dispatched", type: "date" },
            { key: "warrantyCell", label: "Warranty until", exportKey: "warrantyISO" },
            { key: "calls", label: "Service calls", type: "num" },
          ]} />
      </div>
    </div>
  );
}

function Chip({ href, label, count, on }: { href: string; label: string; count: number; on: boolean }) {
  return (
    <Link href={href} aria-current={on ? "true" : undefined}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400",
        on ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-200 hover:bg-slate-50",
      )}>
      {label}<span className={cn("tabular-nums", on ? "text-indigo-100" : "text-slate-400")}>{count}</span>
    </Link>
  );
}
