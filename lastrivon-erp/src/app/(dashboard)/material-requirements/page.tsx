import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { MR_SOURCES, MR_SOURCE_LABELS, MR_STATUS_LABELS } from "@/lib/materialRequirements";
import { listRequirementsData } from "@/server/api/materialRequirements";

export const dynamic = "force-dynamic";

const TABS = [
  { key: "open", label: "Open" },
  { key: "ISSUED", label: "Issued" },
  { key: "CLOSED", label: "Closed" },
  { key: "CANCELLED", label: "Cancelled" },
  { key: "ALL", label: "All" },
] as const;
type TabKey = (typeof TABS)[number]["key"];

export default async function MaterialRequirementsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("material-requirements");
  const sp = await searchParams;
  const raw = Array.isArray(sp.status) ? sp.status[0] : sp.status;
  const tab: TabKey = TABS.find((t) => t.key === raw)?.key ?? "open";
  const data = await listRequirementsData({ status: tab, take: 1000 }, user);
  const canWrite = can(user.role, "material-requirements", "write");
  const c = data.counts;
  const total = c.OPEN + c.PARTIALLY_ISSUED + c.ISSUED + c.CLOSED + c.CANCELLED;
  const tabCount: Record<TabKey, number> = {
    open: c.OPEN + c.PARTIALLY_ISSUED, ISSUED: c.ISSUED, CLOSED: c.CLOSED, CANCELLED: c.CANCELLED, ALL: total,
  };
  const openRows = tab === "open" ? data.rows : (await listRequirementsData({ status: "open", take: 1000 }, user)).rows;
  const short = openRows.filter((r) => r.shortLines > 0 && r.source !== "BOM_APPROVAL").length;
  const planning = openRows.filter((r) => r.source === "BOM_APPROVAL").length;

  const rows = data.rows.map((r) => ({
    id: r.id,
    number: r.number,
    date: r.date,
    sourceLabel: MR_SOURCE_LABELS[r.source as keyof typeof MR_SOURCE_LABELS] ?? r.source,
    source: r.source,
    forDoc: r.jobcardNumber ? `Work order ${r.jobcardNumber}` : r.projectCode ? `Project ${r.projectCode}` : "Stores",
    project: r.projectCode ?? "-",
    product: r.itemCode ? `${r.itemCode} · ${r.itemName}` : r.bomCode ?? "-",
    qty: r.qty,
    coverage: `${r.coveredLines}/${r.lineCount}`,
    shortLines: r.shortLines,
    shortChip: r.shortLines > 0 && (r.status === "OPEN" || r.status === "PARTIALLY_ISSUED")
      ? <span className="text-xs font-semibold text-rose-700">{r.shortLines} short</span>
      : "",
    status: r.status,
    statusLabel: MR_STATUS_LABELS[r.status],
    search: [r.number, r.jobcardNumber, r.projectCode, r.bomCode, r.itemCode, r.itemName].filter(Boolean).join(" "),
  }));

  const kpis = [
    { label: "Open requirements", value: tabCount.open, sub: `${c.PARTIALLY_ISSUED} partly issued`, href: "/material-requirements", tone: "text-indigo-700" },
    { label: "Short of material", value: short, sub: "raise a shortage indent", href: "/material-requirements", tone: "text-rose-700" },
    { label: "Planning (BOM approval)", value: planning, sub: "reserved when work orders are released", href: "/material-requirements", tone: "text-sky-700" },
    { label: "Fully issued", value: c.ISSUED, sub: "all material at the shop floor", href: "/material-requirements?status=ISSUED", tone: "text-emerald-700" },
  ];

  return (
    <div>
      <PageHeader
        title="Material Requirements"
        subtitle="What each work order or planned build needs from stores — reserved from stock, indented when short, closed as it is issued"
        actions={canWrite ? <LinkButton href="/material-requirements/new" label="New requirement" /> : undefined}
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

      <nav className="mb-3 flex flex-wrap gap-1 border-b border-slate-200" aria-label="Requirement status">
        {TABS.map((t) => (
          <Link key={t.key} href={t.key === "open" ? "/material-requirements" : `/material-requirements?status=${t.key}`}
            aria-current={tab === t.key ? "page" : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t.key ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {t.label} <span className="ml-1 rounded-full bg-slate-100 px-1.5 text-[11px] text-slate-500">{tabCount[t.key]}</span>
          </Link>
        ))}
      </nav>
      {data.truncated && <p className="mb-3 text-xs text-amber-700">Showing the newest 1,000 requirements.</p>}

      {total === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No material requirements yet</p>
          <p className="mt-1 text-sm text-slate-500">
            Releasing a work order raises its requirement automatically. You can also explode a BOM here to reserve material and indent the shortage.
          </p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/material-requirements/new" label="New requirement" /></div>}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/material-requirements/"
          searchKeys={["search"]}
          dateRangeKey="date"
          exportName="material-requirements"
          pageSize={20}
          emptyText={tab === "open" ? "No open requirements — everything requested has been issued." : "No requirements in this view."}
          filters={[
            { key: "source", label: "Source", options: MR_SOURCES.map((s) => ({ value: s, label: MR_SOURCE_LABELS[s] })) },
            ...(tab === "open" || tab === "ALL"
              ? [{ key: "status", label: "Status", options: Object.entries(MR_STATUS_LABELS).map(([value, label]) => ({ value, label })) }]
              : []),
          ]}
          columns={[
            { key: "number", label: "Requirement", type: "docnum" },
            { key: "date", label: "Date", type: "date" },
            { key: "sourceLabel", label: "Source", type: "badge" },
            { key: "forDoc", label: "For" },
            { key: "product", label: "Product" },
            { key: "qty", label: "Qty", type: "qty" },
            { key: "coverage", label: "Lines covered" },
            { key: "shortChip", label: "" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
    </div>
  );
}
