import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate, fmtQty } from "@/lib/format";
import { Badge, LinkButton, PageHeader } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { WAREHOUSE_KIND_LABELS, effectiveKind, isNettable, type WarehouseKindKey } from "@/lib/warehouseKind";
import { SYSTEM_WAREHOUSE_CODES, qcStoreBlocker, usageBlockers, warehouseUsage } from "@/server/api/controls";
import { WarehouseForm } from "@/components/controls/WarehouseForm";
import { WarehouseStatusAction } from "@/components/controls/WarehouseStatusAction";

export const dynamic = "force-dynamic";

const QTY_EPS = 0.0005;

export default async function WarehouseDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("warehouses");
  const { id } = await params;
  const warehouseId = posInt(id);
  if (!warehouseId) notFound();
  const wh = await prisma.warehouse.findUnique({ where: { id: warehouseId }, include: { inCharge: { select: { id: true, name: true } } } });
  if (!wh) notFound();
  const canWrite = can(user.role, "warehouses", "write");

  const [usage, qcBlock, balances, recent, inCharges] = await Promise.all([
    warehouseUsage(wh.id),
    qcStoreBlocker(wh),
    prisma.stockLedger.groupBy({ by: ["itemId"], where: { warehouseId: wh.id }, _sum: { qtyIn: true, qtyOut: true } }),
    prisma.stockLedger.findMany({
      where: { warehouseId: wh.id },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      take: 15,
      include: { item: { select: { code: true, name: true } } },
    }),
    canWrite
      ? prisma.user.findMany({ where: { isActive: true, role: { not: "VENDOR" } }, orderBy: { name: "asc" }, select: { id: true, name: true, role: true } })
      : Promise.resolve([] as { id: number; name: string; role: string }[]),
  ]);
  const onHand = balances
    .map((b) => ({ itemId: b.itemId, qty: Number(b._sum.qtyIn ?? 0) - Number(b._sum.qtyOut ?? 0) }))
    .filter((b) => Math.abs(b.qty) > QTY_EPS);
  const items = onHand.length
    ? await prisma.item.findMany({ where: { id: { in: onHand.map((b) => b.itemId) } }, select: { id: true, code: true, name: true, uom: { select: { code: true } } } })
    : [];
  const itemById = new Map(items.map((i) => [i.id, i]));
  const stockRows = onHand
    .map((b) => ({ ...b, item: itemById.get(b.itemId) }))
    .sort((a, b) => (a.item?.code ?? "").localeCompare(b.item?.code ?? ""));

  const kind = effectiveKind(wh);
  const code = wh.code.toUpperCase();
  const isSystem = (SYSTEM_WAREHOUSE_CODES as readonly string[]).includes(code);
  const blockers = usageBlockers(usage);
  const lockKind = code === "WH-BAY" ? "WH-BAY is the shop floor and always stays Shop floor (WIP)." : null;
  // An inactive in-charge still shows in the picker so saving does not silently drop them.
  const pickerUsers = wh.inCharge && !inCharges.some((u) => u.id === wh.inCharge?.id)
    ? [...inCharges, { id: wh.inCharge.id, name: `${wh.inCharge.name} (inactive)`, role: "" }]
    : inCharges;

  return (
    <div>
      <PageHeader
        title={`${wh.code} · ${wh.name}`}
        subtitle={`${WAREHOUSE_KIND_LABELS[kind]} — ${isNettable(kind) ? "its stock counts as available" : "its stock is not counted as available"}`}
        actions={<LinkButton href="/warehouses" label="All warehouses" variant="secondary" />}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Badge status={wh.isActive ? "ACTIVE" : "INACTIVE"} label={wh.isActive ? "Active" : "Inactive"} />
        <Badge status="PLAIN" label={WAREHOUSE_KIND_LABELS[kind as WarehouseKindKey]} />
        {isSystem && <Badge status="PLAIN" label="System warehouse" />}
        {wh.gstin && <span className="text-xs text-slate-500">GSTIN {wh.gstin}</span>}
        <span className="text-xs text-slate-500">In-charge: {wh.inCharge?.name ?? "none"}</span>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_360px]">
        <div className="space-y-4">
          <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200" aria-labelledby="wh-details">
            <h2 id="wh-details" className="mb-3 text-sm font-semibold text-slate-800">Details</h2>
            {canWrite ? (
              <WarehouseForm mode="edit" id={wh.id} inCharges={pickerUsers} lockKind={lockKind}
                initial={{ code: wh.code, name: wh.name, kind: (wh.kind === "STORE" ? kind : wh.kind) as WarehouseKindKey, address: wh.address ?? "", gstin: wh.gstin ?? "", inChargeId: wh.inChargeId ? String(wh.inChargeId) : "" }} />
            ) : (
              <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                <div><dt className="text-xs text-slate-500">Code</dt><dd className="font-medium text-slate-800">{wh.code}</dd></div>
                <div><dt className="text-xs text-slate-500">Name</dt><dd className="text-slate-800">{wh.name}</dd></div>
                <div><dt className="text-xs text-slate-500">Kind</dt><dd className="text-slate-800">{WAREHOUSE_KIND_LABELS[kind]}</dd></div>
                <div><dt className="text-xs text-slate-500">In-charge</dt><dd className="text-slate-800">{wh.inCharge?.name ?? "—"}</dd></div>
                <div><dt className="text-xs text-slate-500">Branch GSTIN</dt><dd className="text-slate-800">{wh.gstin ?? "—"}</dd></div>
                <div className="sm:col-span-2"><dt className="text-xs text-slate-500">Address</dt><dd className="text-slate-800">{wh.address ?? "—"}</dd></div>
              </dl>
            )}
          </section>

          <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-labelledby="wh-stock">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <h2 id="wh-stock" className="text-sm font-semibold text-slate-800">Stock on hand</h2>
              {can(user.role, "stock", "read") && (
                <Link href={`/stock?warehouseId=${wh.id}`} className="text-xs text-indigo-700 hover:underline">Stock register</Link>
              )}
            </div>
            <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead><tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2 text-left">Item</th><th className="px-3 py-2 text-left">Name</th><th className="px-3 py-2 text-right">Qty</th>
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {stockRows.length === 0 ? (
                  <tr><td colSpan={3} className="px-3 py-6 text-center text-sm text-slate-400">No stock in this warehouse.</td></tr>
                ) : stockRows.map((r) => (
                  <tr key={r.itemId}>
                    <td className="px-3 py-2 font-medium text-indigo-700"><Link href={`/items/${r.itemId}`}>{r.item?.code ?? `#${r.itemId}`}</Link></td>
                    <td className="px-3 py-2 text-slate-700">{r.item?.name ?? "—"}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${r.qty < 0 ? "text-rose-700" : "text-slate-800"}`}>{fmtQty(r.qty)} {r.item?.uom?.code ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </section>

          <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-labelledby="wh-moves">
            <h2 id="wh-moves" className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Recent movements</h2>
            <div className="overflow-x-auto">
              <table className="min-w-full border-collapse text-sm">
                <thead><tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2 text-left">Date</th><th className="px-3 py-2 text-left">Type</th><th className="px-3 py-2 text-left">Reference</th>
                  <th className="px-3 py-2 text-left">Item</th><th className="px-3 py-2 text-right">In</th><th className="px-3 py-2 text-right">Out</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {recent.length === 0 ? (
                    <tr><td colSpan={6} className="px-3 py-6 text-center text-sm text-slate-400">No movements yet.</td></tr>
                  ) : recent.map((m) => (
                    <tr key={m.id}>
                      <td className="px-3 py-2 text-slate-700">{fmtDate(m.date)}</td>
                      <td className="px-3 py-2"><Badge status="PLAIN" label={m.refType.replace(/_/g, " ")} /></td>
                      <td className="px-3 py-2 text-slate-700">{m.refNo ?? "—"}</td>
                      <td className="px-3 py-2 text-slate-700">{m.item.code}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-emerald-700">{Number(m.qtyIn) ? fmtQty(Number(m.qtyIn)) : ""}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-rose-700">{Number(m.qtyOut) ? fmtQty(Number(m.qtyOut)) : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <AuditHistory entity="Warehouse" id={wh.id} />
        </div>

        <aside className="space-y-4">
          <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200" aria-labelledby="wh-usage">
            <h2 id="wh-usage" className="mb-2 text-sm font-semibold text-slate-800">Open work in this warehouse</h2>
            <ul className="space-y-1 text-sm text-slate-700">
              <li className="flex justify-between"><span>Items on hand</span><span className="tabular-nums">{usage.stockItems}</span></li>
              <li className="flex justify-between"><span>Draft / pending stock entries</span><span className="tabular-nums">{usage.openStockEntries}</span></li>
              <li className="flex justify-between"><span>Draft stock transfers</span><span className="tabular-nums">{usage.draftTransfers}</span></li>
              <li className="flex justify-between"><span>Lines on pending GRNs</span><span className="tabular-nums">{usage.pendingGrnLines}</span></li>
              <li className="flex justify-between"><span>Draft dispatch challans</span><span className="tabular-nums">{usage.draftDispatches}</span></li>
              <li className="flex justify-between"><span>Draft delivery challans</span><span className="tabular-nums">{usage.draftDeliveryChallans}</span></li>
              <li className="flex justify-between"><span>Active stock reservations</span><span className="tabular-nums">{usage.activeReservations}</span></li>
              <li className="flex justify-between"><span>Open production batches</span><span className="tabular-nums">{usage.openProductionBatches}</span></li>
              <li className="flex justify-between"><span>Unprocessed sales / purchase returns</span><span className="tabular-nums">{usage.openReturns}</span></li>
            </ul>
            {qcBlock && <p className="mt-2 text-[11px] leading-4 text-amber-800">{qcBlock}</p>}
          </section>
          {canWrite && (
            <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200" aria-labelledby="wh-status">
              <h2 id="wh-status" className="mb-2 text-sm font-semibold text-slate-800">Status</h2>
              <WarehouseStatusAction id={wh.id} code={wh.code} isActive={wh.isActive} blockers={qcBlock ? [...blockers, qcBlock] : blockers}
                systemReason={isSystem && wh.isActive ? `${wh.code} is a system warehouse the app posts to; it always stays active.` : null} />
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
