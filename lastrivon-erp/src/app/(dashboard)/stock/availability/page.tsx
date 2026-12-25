import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { HttpError, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { WAREHOUSE_KIND_LABELS } from "@/lib/warehouseKindMeta";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton, Badge } from "@/components/ui";
import { LineTable } from "@/components/DocDetail";
import { stockAvailabilityData, type AvailabilityData } from "@/server/api/reservations";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";

export default async function StockAvailabilityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("stock");
  const sp = await searchParams;
  const one = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const itemId = posInt(one("itemId"));
  const q = (one("q") ?? "").trim().slice(0, 100);
  let data: AvailabilityData;
  try {
    data = await stockAvailabilityData(itemId ? { itemId } : { q, take: 500 }, user);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) notFound();
    throw e;
  }
  const canHold = can(user.role, "stock-reservations", "write");
  const seeHolds = can(user.role, "stock-reservations", "read");

  const rows = data.rows.map((r) => ({
    id: r.itemId,
    href: `/stock/availability?itemId=${r.itemId}`,
    code: r.code,
    name: r.name,
    uom: r.uom ?? "",
    physical: r.physical,
    held: r.held,
    reserved: r.reserved,
    atp: r.atp,
    atpChip: r.atp < -0.0005
      ? <span className="text-xs font-semibold text-rose-700">over-reserved</span>
      : r.minStock > 0 && r.atp < r.minStock ? <span className="text-xs font-semibold text-amber-700">below min</span> : "",
    pendingQc: r.pendingQc,
    wip: r.wip,
    rejected: r.rejected,
    search: `${r.code} ${r.name}`,
  }));
  const it = data.item;

  return (
    <div className="space-y-5">
      <PageHeader
        title={it ? `Availability · ${it.code}` : "Stock availability (ATP)"}
        subtitle={it ? it.name : "Available to promise = stock in stores − held lots − reserved. Shop-floor, QC-hold and rejection stores are not available stock."}
        actions={
          <div className="flex flex-wrap gap-2">
            {it && <LinkButton href="/stock/availability" label="All items" variant="secondary" />}
            {seeHolds && <LinkButton href={it ? `/stock-reservations?itemId=${it.itemId}` : "/stock-reservations"} label="Reservations" variant="secondary" />}
            {canHold && it && <LinkButton href={`/stock-reservations/new?itemId=${it.itemId}`} label="Hold stock" />}
          </div>
        }
      />

      {!it && (
        <form method="get" className="flex flex-wrap items-end gap-2 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200" role="search">
          <label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-xs font-medium text-slate-600">
            Item code or name
            <input name="q" defaultValue={q} placeholder="e.g. RM-PLATE" className="rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-800 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100" />
          </label>
          <button type="submit" className="rounded-md bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700">Search</button>
          {q && <Link href="/stock/availability" className="px-2 py-2 text-sm text-slate-500 hover:text-slate-700">Clear</Link>}
          <p className="w-full text-xs text-slate-500">{q ? `Items matching “${q}”.` : "Showing every item with stock or a reservation."}</p>
        </form>
      )}

      {it && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {[
              { label: "In stores", value: it.physical, tone: "text-slate-800" },
              { label: "Held lots", value: it.held, tone: "text-amber-700" },
              { label: "Reserved", value: it.reserved, tone: "text-indigo-700" },
              { label: "Available to promise", value: it.atp, tone: it.atp < 0 ? "text-rose-700" : "text-emerald-700" },
              { label: "Pending QC", value: it.pendingQc, tone: "text-sky-700" },
            ].map((k) => (
              <div key={k.label} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
                <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
                <div className={`mt-1 text-2xl font-bold tabular-nums ${k.tone}`}>{fmtQty(k.value)}</div>
                <div className="mt-0.5 text-xs text-slate-500">{it.uom ?? ""}</div>
              </div>
            ))}
          </div>

          <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
            <h2 className="mb-3 text-sm font-semibold text-slate-800">By store</h2>
            {(data.floating ?? 0) > 0 && (
              <p className="mb-3 text-xs text-slate-500">{fmtQty(data.floating ?? 0)} is reserved from any store; each store&apos;s figure includes the share it must cover.</p>
            )}
            <LineTable
              columns={[{ label: "Store" }, { label: "Kind" }, { label: "In store" }, { label: "Held lots" }, { label: "Reserved" }, { label: "Available" }]}
              rows={(data.warehouses ?? []).map((w) => ({
                key: w.warehouseId,
                cells: [
                  <span key="c">{w.code} · {w.name}{!w.active && <span className="ml-1 text-[11px] text-rose-600">inactive</span>}</span>,
                  <span key="k" className={w.nettable ? "" : "text-slate-400"}>{WAREHOUSE_KIND_LABELS[w.kind as keyof typeof WAREHOUSE_KIND_LABELS] ?? w.kind}{w.nettable ? "" : " (not available)"}</span>,
                  fmtQty(w.physical),
                  fmtQty(w.held),
                  fmtQty(w.reserved),
                  <span key="a" className={w.atp < -0.0005 ? "font-semibold text-rose-700" : w.nettable ? "font-medium text-emerald-700" : "text-slate-400"}>{w.nettable ? fmtQty(w.atp) : "-"}</span>,
                ],
              }))}
            />
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
              <h2 className="mb-3 text-sm font-semibold text-slate-800">Who holds it</h2>
              {(data.reservations ?? []).length === 0 ? (
                <p className="text-sm text-slate-500">No active reservation.</p>
              ) : (
                <LineTable
                  columns={[{ label: "For" }, { label: "Store" }, { label: "Open" }, { label: "Since" }]}
                  rows={(data.reservations ?? []).map((r) => ({
                    key: r.id,
                    cells: [
                      <span key="f">
                        <Badge status="PLAIN" label={r.refTypeLabel} />{" "}
                        {r.refHref ? <Link href={r.refHref} className={linkCls}>{r.refLabel}</Link> : r.refLabel}
                        {seeHolds && <Link href={`/stock-reservations/${r.id}`} className="ml-1 text-[11px] text-slate-400 hover:underline">#{r.id}</Link>}
                      </span>,
                      r.warehouseCode ?? "Any",
                      fmtQty(r.openQty),
                      fmtDateTime(r.createdAt),
                    ],
                  }))}
                />
              )}
              {(data.hiddenReservations ?? 0) > 0 && (
                <p className="mt-2 text-xs text-slate-500">{data.hiddenReservations} more held for work orders not assigned to you.</p>
              )}
            </div>
            <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
              <h2 className="mb-3 text-sm font-semibold text-slate-800">Waiting for QC</h2>
              <p className="mb-2 text-xs text-slate-500">
                {fmtQty(it.pendingGrn)} received on pending GRNs · {fmtQty(it.qcHold)} in QC hold · {fmtQty(it.wip)} on the shop floor · {fmtQty(it.rejected)} rejected
              </p>
              {(data.pendingGrns ?? []).length === 0 ? (
                <p className="text-sm text-slate-500">No pending GRN for this item.</p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {(data.pendingGrns ?? []).map((g) => (
                    <li key={`${g.grnId}-${g.qty}`}>
                      <Link href={`/grn/${g.grnId}`} className={linkCls}>{g.number}</Link>{" "}
                      <span className="text-slate-500">{fmtDate(g.date)} · {fmtQty(g.qty)}{g.warehouseCode ? ` into ${g.warehouseCode}` : ""}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      )}

      {!it && (
        <DataTable
          rows={rows}
          rowHrefKey="href"
          searchKeys={["search"]}
          exportName="stock-availability"
          pageSize={25}
          emptyText={q ? "No stocked item matches that search." : "No item has stock or a reservation yet."}
          columns={[
            { key: "code", label: "Item", type: "strong" },
            { key: "name", label: "Name" },
            { key: "uom", label: "Unit" },
            { key: "physical", label: "In stores", type: "qty" },
            { key: "held", label: "Held lots", type: "qty" },
            { key: "reserved", label: "Reserved", type: "qty" },
            { key: "atp", label: "Available", type: "qty" },
            { key: "atpChip", label: "" },
            { key: "pendingQc", label: "Pending QC", type: "qty" },
            { key: "wip", label: "Shop floor", type: "qty" },
            { key: "rejected", label: "Rejected", type: "qty" },
          ]}
        />
      )}
      {data.truncated && <p className="text-xs text-amber-700">Showing the first 500 items — search to narrow the list.</p>}
    </div>
  );
}
