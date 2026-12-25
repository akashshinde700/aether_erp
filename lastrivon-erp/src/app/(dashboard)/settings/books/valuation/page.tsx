import Link from "next/link";
import { ArrowLeft, BookLock, Boxes, Info, Scale, Truck, TriangleAlert } from "lucide-react";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { Card, EmptyRow, PageHeader, tableCls, td, th } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { DataTable, type Col, type TableFilter } from "@/components/DataTable";
import { fmtDate, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { WAREHOUSE_KIND_LABELS } from "@/lib/warehouseKindMeta";
import { STOCK_OUTSIDE_LABELS, UNIT_VALUE_SOURCES, UNIT_VALUE_SOURCE_LABELS } from "@/lib/valuation";
import { stockValuationPreview, type StockValuationPreview } from "@/server/api/books";
import { RevalueButton } from "./RevalueButton";

export const dynamic = "force-dynamic";

const TYPE_LABELS: Record<string, string> = {
  RAW_MATERIAL: "Raw material",
  SEMI_FINISHED: "Semi-finished",
  FINISHED: "Finished",
  CONSUMABLE: "Consumable",
  SERVICE: "Service",
};

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export default async function StockValuationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("settings");
  const sp = await searchParams;
  const today = todayISO();
  const asked = first(sp.asOf)?.trim() || today;
  let error = "";
  let preview: StockValuationPreview;
  try {
    preview = await stockValuationPreview(asked, user, prisma);
  } catch (e) {
    error = e instanceof Error ? e.message : "Invalid valuation date";
    preview = await stockValuationPreview(today, user, prisma);
  }
  const { totals } = preview;
  const diff = totals.difference;
  const matches = Math.abs(diff) < 0.01;

  const rows = preview.rows.map((r) => ({
    id: r.itemId,
    code: r.code,
    name: r.name,
    type: r.type,
    typeLabel: TYPE_LABELS[r.type] ?? r.type,
    qty: r.qty,
    uom: r.uom ?? "-",
    rate: r.rate,
    source: r.source,
    sourceLabel: UNIT_VALUE_SOURCE_LABELS[r.source],
    value: r.value,
    note: [
      r.source === "BOM_ROLLUP" && r.bomCostBasis === "FROZEN" ? "Frozen BOM cost" : "",
      r.source === "BOM_ROLLUP" && r.bomCostBasis === "LIVE" ? "Live BOM roll-up" : "",
      r.bomCyclic ? "BOM is cyclic: not rolled up" : "",
      r.missingRates > 0 ? `${r.missingRates} BOM line${r.missingRates === 1 ? "" : "s"} without a rate` : "",
    ].filter(Boolean).join(" · ") || "-",
    href: `/items/${r.itemId}`,
  }));
  const columns: Col[] = [
    { key: "code", label: "Code", type: "strong" },
    { key: "name", label: "Item" },
    { key: "typeLabel", label: "Type", exportKey: "type" },
    { key: "qty", label: "Qty on hand", type: "qty" },
    { key: "uom", label: "UoM" },
    { key: "rate", label: "Unit value", type: "money" },
    { key: "sourceLabel", label: "Rate source", type: "badge", exportKey: "source" },
    { key: "value", label: "Value", type: "money" },
    { key: "note", label: "Notes" },
  ];
  const filters: TableFilter[] = [
    { key: "source", label: "Rate source", options: UNIT_VALUE_SOURCES.map((s) => ({ value: s, label: UNIT_VALUE_SOURCE_LABELS[s] })) },
    { key: "type", label: "Item type", options: Object.entries(TYPE_LABELS).map(([value, label]) => ({ value, label })) },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Stock valuation"
        subtitle={`Stock on hand and material with job workers at the end of ${fmtDate(preview.asOf)}, at today's unit values, against the Stock ledger (1300)`}
        actions={
          <Link href="/settings/books" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Books
          </Link>
        }
      />

      <Card>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <form method="get" className="flex flex-wrap items-end gap-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-slate-600">Valuation date</span>
              <input
                type="date" name="asOf" defaultValue={preview.asOf} max={today} required
                className="rounded-md border-0 bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 focus:ring-2 focus:ring-inset focus:ring-indigo-500"
              />
            </label>
            <button type="submit" className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
              Show
            </button>
            {preview.asOf !== today && <Link href="/settings/books/valuation" className="pb-2 text-xs text-indigo-700 hover:underline">Today</Link>}
          </form>
          <RevalueButton asOf={preview.asOf} difference={diff} disabledReason={preview.revalueBlockedReason} />
        </div>
        {error && <p role="alert" className="mt-3 text-xs text-rose-700">{error} — showing today instead.</p>}
        {preview.booksLockedUntil && (
          <p className="mt-3 text-xs text-slate-500">Books are locked up to {fmtDate(preview.booksLockedUntil)}: a revaluation must be dated after that day.</p>
        )}
      </Card>

      <KpiGrid cols={5}>
        <KpiCard label="Stock in stores" value={fmtMoney(totals.value)} sub={`${totals.items} item${totals.items === 1 ? "" : "s"} on hand`} icon={<Boxes className="h-4 w-4" />} tone="blue" />
        <KpiCard label="With third parties" value={fmtMoney(totals.outside)} sub={`${preview.outside.length} line${preview.outside.length === 1 ? "" : "s"} at job workers / on challans`} icon={<Truck className="h-4 w-4" />} tone="slate" />
        <KpiCard label="Ledger (Stock 1300)" value={fmtMoney(totals.ledger)} sub={`Posted journals up to ${fmtDate(preview.asOf)}`} icon={<BookLock className="h-4 w-4" />} tone="violet" />
        <KpiCard label="Difference" value={fmtMoney(diff)} sub={matches ? "Ledger matches the valuation" : diff > 0 ? "Ledger is short: a revaluation debits Stock" : "Ledger is over: a revaluation credits Stock"} icon={<Scale className="h-4 w-4" />} tone={matches ? "green" : "amber"} />
        <KpiCard label="Items without a rate" value={totals.zeroRateItems} sub="Valued at 0 — set a purchase rate or standard cost" icon={<Info className="h-4 w-4" />} tone={totals.zeroRateItems ? "red" : "slate"} />
      </KpiGrid>
      <p className="-mt-2 text-[11px] text-slate-500">
        Difference = stock in stores + material with third parties − ledger. Material sent on job work or on returnable and
        branch-transfer delivery challans has left the stores without a journal, so the ledger still carries it.
      </p>

      {!preview.stockAccount.exists && (
        <p role="alert" className="flex items-center gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          The chart of accounts has no Stock account (1300). Add it under Accounts before posting a revaluation.
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card title="By rate source">
          <table className={tableCls}>
            <thead><tr><th className={th}>Source</th><th className={`${th} text-right`}>Items</th><th className={`${th} text-right`}>Value</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {UNIT_VALUE_SOURCES.map((s) => (
                <tr key={s}>
                  <td className={td}>{UNIT_VALUE_SOURCE_LABELS[s]}</td>
                  <td className={`${td} text-right tabular-nums`}>{preview.bySource[s].items}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(preview.bySource[s].value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-slate-400">
            Order: GRN weighted average → item purchase rate → item standard cost → approved standard BOM roll-up (finished and semi-finished items) → no rate.
          </p>
        </Card>
        <Card title="By warehouse">
          <table className={tableCls}>
            <thead><tr><th className={th}>Warehouse</th><th className={th}>Kind</th><th className={`${th} text-right`}>Items</th><th className={`${th} text-right`}>Value</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {preview.byWarehouse.length === 0 && <EmptyRow colSpan={4} text="No stock on hand." />}
              {preview.byWarehouse.map((w) => (
                <tr key={w.warehouseId}>
                  <td className={td}><span className="font-medium text-slate-900">{w.code}</span> <span className="text-slate-500">{w.name}</span></td>
                  <td className={td}>{WAREHOUSE_KIND_LABELS[w.kind] ?? w.kind}</td>
                  <td className={`${td} text-right tabular-nums`}>{w.items}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(w.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>

      <Card title="With third parties">
        <table className={tableCls}>
          <thead>
            <tr>
              <th className={th}>Challan</th><th className={th}>Held as</th><th className={th}>Party</th><th className={th}>Item</th>
              <th className={`${th} text-right`}>Qty</th><th className={`${th} text-right`}>Unit value</th><th className={`${th} text-right`}>Value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {preview.outside.length === 0 && <EmptyRow colSpan={7} text="No material with job workers or on delivery challans on this day." />}
            {preview.outside.map((o) => (
              <tr key={`${o.kind}-${o.docId}-${o.itemId}`}>
                <td className={td}><Link href={o.href} className="font-medium text-indigo-700 hover:underline">{o.number}</Link></td>
                <td className={td}>{STOCK_OUTSIDE_LABELS[o.kind]}</td>
                <td className={td}>{o.partyName}</td>
                <td className={td}><span className="font-medium text-slate-900">{o.code}</span> <span className="text-slate-500">{o.name}</span></td>
                <td className={`${td} text-right tabular-nums`}>{fmtQty(o.qty)}{o.uom ? ` ${o.uom}` : ""}</td>
                <td className={`${td} text-right tabular-nums`}>{o.source === "NONE" ? <span className="text-rose-600">No rate</span> : fmtMoney(o.rate)}</td>
                <td className={`${td} text-right tabular-nums`}>{fmtMoney(o.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {preview.outside.length > 0 && (
          <p className="mt-2 text-[11px] text-slate-500">
            {preview.outsideWarehouses.jobworkChallans} job-work challan{preview.outsideWarehouses.jobworkChallans === 1 ? "" : "s"} and{" "}
            {preview.outsideWarehouses.deliveryChallans} delivery challan{preview.outsideWarehouses.deliveryChallans === 1 ? "" : "s"}. Job work counts what
            is still pending at the job worker (sent − received − used − rejected); used and rejected quantities are no longer stock.
          </p>
        )}
      </Card>

      <Card title="Items">
        <DataTable
          rows={rows}
          columns={columns}
          filters={filters}
          searchKeys={["code", "name", "note"]}
          rowHrefKey="href"
          pageSize={25}
          exportName={`stock-valuation-${preview.asOf}`}
          emptyText="No stock on hand on this day."
        />
        <p className="mt-2 text-[11px] text-slate-400">
          Quantities: {fmtQty(preview.rows.reduce((s, r) => s + r.qty, 0))} units across {preview.rows.length} items. Unit values are today&apos;s rates, not the rates on the valuation date.
        </p>
      </Card>
    </div>
  );
}
