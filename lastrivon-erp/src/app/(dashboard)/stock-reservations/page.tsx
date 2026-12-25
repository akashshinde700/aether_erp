import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { canOpen } from "@/lib/actionCenter";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { RESERVATION_REF_LABELS, RESERVATION_REF_TYPES } from "@/lib/reservations";
import { listReservationsData } from "@/server/api/reservations";

export const dynamic = "force-dynamic";

const TABS = [
  { key: "ACTIVE", label: "Active" },
  { key: "CONSUMED", label: "Consumed" },
  { key: "RELEASED", label: "Released" },
  { key: "ALL", label: "All" },
] as const;
type TabKey = (typeof TABS)[number]["key"];

export default async function StockReservationsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("stock-reservations");
  const sp = await searchParams;
  const one = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const tab: TabKey = TABS.find((t) => t.key === one("status"))?.key ?? "ACTIVE";
  const itemId = posInt(one("itemId"));
  const projectId = posInt(one("projectId"));
  const refTypeParam = one("refType");
  const refType = (RESERVATION_REF_TYPES as readonly string[]).includes(refTypeParam ?? "") ? refTypeParam : undefined;
  const filters = { itemId: itemId ?? undefined, projectId: projectId ?? undefined, refType, take: 1000 };
  const data = await listReservationsData({ ...filters, status: tab }, user);
  const activeData = tab === "ACTIVE" ? data : await listReservationsData({ ...filters, status: "ACTIVE" }, user);
  const canWrite = can(user.role, "stock-reservations", "write");
  const total = data.counts.ACTIVE + data.counts.CONSUMED + data.counts.RELEASED;
  const keep = (extra: Record<string, string>) => {
    const q = new URLSearchParams();
    if (itemId) q.set("itemId", String(itemId));
    if (projectId) q.set("projectId", String(projectId));
    if (refType) q.set("refType", refType);
    for (const [k, v] of Object.entries(extra)) if (v) q.set(k, v);
    const s = q.toString();
    return s ? `/stock-reservations?${s}` : "/stock-reservations";
  };

  const rows = data.rows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    item: `${r.itemCode} · ${r.itemName}`,
    warehouse: r.warehouseCode ?? "Any store",
    qty: r.qty,
    consumedQty: r.consumedQty,
    openQty: r.openQty,
    uom: r.uom ?? "",
    refType: r.refType,
    refTypeLabel: r.refTypeLabel,
    ref: r.refLabel,
    project: r.projectCode ?? "-",
    status: r.status,
    createdBy: r.createdBy ?? "-",
    notes: r.notes ?? "",
    search: [r.itemCode, r.itemName, r.refLabel, r.projectCode, r.notes, r.warehouseCode].filter(Boolean).join(" "),
  }));
  const byType = (t: string) => activeData.rows.filter((r) => r.refType === t).length;
  const kpis = [
    { label: "Active holds", value: activeData.rows.length, sub: "stock promised to documents", href: keep({}), tone: "text-indigo-700" },
    { label: "Work orders & requirements", value: byType("JOBCARD") + byType("MATERIAL_REQUIREMENT"), sub: "held for production", href: "/stock-reservations?refType=MATERIAL_REQUIREMENT", tone: "text-emerald-700" },
    { label: "Sales orders & projects", value: byType("SALES_ORDER") + byType("PROJECT"), sub: "held for customers", href: "/stock-reservations?refType=SALES_ORDER", tone: "text-sky-700" },
    { label: "Manual holds", value: byType("MANUAL"), sub: "released by stores when no longer needed", href: "/stock-reservations?refType=MANUAL", tone: "text-amber-700" },
  ];
  const warehouses = [...new Set(data.rows.map((r) => r.warehouseCode ?? "Any store"))].sort();

  return (
    <div>
      <PageHeader
        title="Stock Reservations"
        subtitle="Stock promised to work orders, material requirements, sales orders, projects and manual holds — it is not available to anyone else"
        actions={
          <div className="flex flex-wrap gap-2">
            {/* The availability view is the stock module: a Department Head reads reservations, not stock. */}
            {canOpen(user.role, "/stock/availability") && <LinkButton href="/stock/availability" label="Availability (ATP)" variant="secondary" />}
            {canWrite && <LinkButton href="/stock-reservations/new" label="Hold stock" />}
          </div>
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => (
          <Link key={k.label} href={k.href} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-300">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{k.label}</div>
            <div className={`mt-1 text-2xl font-bold tabular-nums ${k.tone}`}>{k.value}</div>
            <div className="mt-0.5 text-xs text-slate-500">{k.sub}</div>
          </Link>
        ))}
      </div>

      <nav className="mb-3 flex flex-wrap gap-1 border-b border-slate-200" aria-label="Reservation status">
        {TABS.map((t) => (
          <Link key={t.key} href={keep(t.key === "ACTIVE" ? {} : { status: t.key })}
            aria-current={tab === t.key ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {t.label}
            <span className="ml-1 rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{t.key === "ALL" ? total : data.counts[t.key]}</span>
          </Link>
        ))}
      </nav>

      {(itemId || projectId || refType) && (
        <p className="mb-3 text-xs text-slate-500">
          Filtered{refType ? ` to ${RESERVATION_REF_LABELS[refType as keyof typeof RESERVATION_REF_LABELS].toLowerCase()}s` : ""}
          {itemId ? " for one item" : ""}{projectId ? " for one project" : ""} ·{" "}
          <Link href={tab === "ACTIVE" ? "/stock-reservations" : `/stock-reservations?status=${tab}`} className="text-indigo-700 hover:underline">show all</Link>
        </p>
      )}
      {data.hidden > 0 && (
        <p className="mb-3 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200">
          {data.hidden} reservation{data.hidden === 1 ? "" : "s"} for work orders outside your assignments {data.hidden === 1 ? "is" : "are"} not listed.
        </p>
      )}
      {data.truncated && (
        <p className="mb-3 text-xs text-amber-700">Showing the newest 1,000 reservations — filter by item or project to see older ones.</p>
      )}

      {total === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No stock is reserved yet</p>
          <p className="mt-1 text-sm text-slate-500">
            Work orders and material requirements reserve their material when they are released. Stores can also hold stock for a sales order, a project or any other reason.
          </p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/stock-reservations/new" label="Hold stock" /></div>}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/stock-reservations/"
          searchKeys={["search"]}
          dateRangeKey="createdAt"
          exportName="stock-reservations"
          pageSize={20}
          emptyText="No reservations in this view."
          filters={[
            { key: "refType", label: "Held for", options: RESERVATION_REF_TYPES.map((t) => ({ value: t, label: RESERVATION_REF_LABELS[t] })) },
            { key: "warehouse", label: "Store", options: warehouses.map((w) => ({ value: w, label: w })) },
          ]}
          columns={[
            { key: "id", label: "#", type: "num" },
            { key: "createdAt", label: "Reserved on", type: "date" },
            { key: "item", label: "Item", type: "strong" },
            { key: "warehouse", label: "Store" },
            { key: "qty", label: "Reserved", type: "qty" },
            { key: "consumedQty", label: "Used", type: "qty" },
            { key: "openQty", label: "Open", type: "qty" },
            { key: "uom", label: "Unit" },
            { key: "refTypeLabel", label: "Held for", type: "badge" },
            { key: "ref", label: "Document" },
            { key: "project", label: "Project" },
            { key: "createdBy", label: "By" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
    </div>
  );
}
