import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { WAREHOUSE_KINDS, WAREHOUSE_KIND_LABELS, effectiveKind, isNettable } from "@/lib/warehouseKind";

export const dynamic = "force-dynamic";

const QTY_EPS = 0.0005;

export default async function WarehousesPage() {
  const user = await requirePageAccess("warehouses");
  const canWrite = can(user.role, "warehouses", "write");
  const [rows, balances] = await Promise.all([
    prisma.warehouse.findMany({ orderBy: { code: "asc" }, include: { inCharge: { select: { name: true } } } }),
    prisma.stockLedger.groupBy({ by: ["warehouseId", "itemId"], _sum: { qtyIn: true, qtyOut: true }, _count: { _all: true } }),
  ]);
  const stock = new Map<number, { qty: number; items: number; movements: number }>();
  for (const b of balances) {
    const s = stock.get(b.warehouseId) ?? { qty: 0, items: 0, movements: 0 };
    const net = Number(b._sum.qtyIn ?? 0) - Number(b._sum.qtyOut ?? 0);
    s.movements += b._count._all;
    if (Math.abs(net) > QTY_EPS) {
      s.qty += net;
      s.items += 1;
    }
    stock.set(b.warehouseId, s);
  }
  const data = rows.map((w) => {
    const kind = effectiveKind(w);
    const s = stock.get(w.id) ?? { qty: 0, items: 0, movements: 0 };
    return {
      id: w.id,
      code: w.code,
      name: w.name,
      kindKey: kind,
      kind: WAREHOUSE_KIND_LABELS[kind],
      available: isNettable(kind) ? "Counts as available" : "Not available",
      inCharge: w.inCharge?.name ?? "—",
      gstin: w.gstin ?? "",
      items: s.items,
      stock: Math.round(s.qty * 1000) / 1000,
      movements: s.movements,
      status: w.isActive ? "ACTIVE" : "INACTIVE",
    };
  });
  const active = data.filter((d) => d.status === "ACTIVE");
  const held = active.filter((d) => d.kindKey === "QC_HOLD" || d.kindKey === "REJECTED");
  return (
    <div>
      <PageHeader title="Warehouses" subtitle="Stores, shop floor, QC hold and rejection locations"
        actions={canWrite ? <LinkButton href="/warehouses/new" label="New Warehouse" /> : undefined} />
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Active warehouses</div>
          <div className="text-xl font-semibold tabular-nums text-slate-900">{active.length}</div>
          <div className="text-[11px] text-slate-400">{data.length - active.length} inactive</div>
        </div>
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Holding stock</div>
          <div className="text-xl font-semibold tabular-nums text-slate-900">{active.filter((d) => d.items > 0).length}</div>
          <div className="text-[11px] text-slate-400">warehouses with items on hand</div>
        </div>
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">QC hold / rejection</div>
          <div className="text-xl font-semibold tabular-nums text-slate-900">{held.reduce((n, d) => n + d.items, 0)}</div>
          <div className="text-[11px] text-slate-400">items waiting in {held.length} blocked store{held.length === 1 ? "" : "s"}</div>
        </div>
        <div className="rounded-xl bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
          <div className="text-xs text-slate-500">Without in-charge</div>
          <div className="text-xl font-semibold tabular-nums text-slate-900">{active.filter((d) => d.inCharge === "—").length}</div>
          <div className="text-[11px] text-slate-400">active warehouses</div>
        </div>
      </div>
      <DataTable rows={data} searchKeys={["code", "name", "kind", "inCharge", "gstin"]} rowHrefPattern="/warehouses/" exportName="warehouses"
        emptyText="No warehouses yet — add the stores your material moves through."
        emptyAction={canWrite ? { href: "/warehouses/new", label: "New Warehouse" } : undefined}
        filters={[
          { key: "kindKey", label: "Kind", options: WAREHOUSE_KINDS.map((k) => ({ value: k, label: WAREHOUSE_KIND_LABELS[k] })) },
          { key: "status", label: "Status", options: [{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }] },
        ]}
        columns={[
          { key: "code", label: "Code", type: "docnum" },
          { key: "name", label: "Name", type: "strong" },
          { key: "kind", label: "Kind", type: "badge" },
          { key: "available", label: "Stock" },
          { key: "inCharge", label: "In-charge" },
          { key: "items", label: "Items on hand", type: "num" },
          { key: "stock", label: "Total qty on hand", type: "qty" },
          { key: "movements", label: "Movements", type: "num" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
