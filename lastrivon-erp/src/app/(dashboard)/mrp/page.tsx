import Link from "next/link";
import { AlertTriangle, CalendarClock, Factory, IndianRupee, PackageSearch, ShoppingCart } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney } from "@/lib/format";
import { PageHeader, LinkButton } from "@/components/ui";
import { DataTable } from "@/components/DataTable";
import { KpiCard, KpiGrid } from "@/components/dash";
import { listMrpRunRows, mrpVisibility } from "@/server/api/mrp";
import { MRP_RUN_STATUS_LABEL } from "@/components/mrp/meta";

export const dynamic = "force-dynamic";

export default async function MrpRunsPage() {
  const user = await requirePageAccess("mrp");
  const canWrite = can(user.role, "mrp", "write");
  const vis = mrpVisibility(user.role);
  const runs = await listMrpRunRows(user);
  // The latest company-wide plan heads the page (a project plan covers one project only).
  const live = (r: (typeof runs)[number]) => r.status === "COMPLETED" || r.status === "FIRMED";
  const latest = runs.find((r) => live(r) && !r.project) ?? runs.find(live) ?? null;
  const projectCodes = [...new Set(runs.map((r) => r.project?.code).filter((c): c is string => Boolean(c)))].sort();

  const rows = runs.map((r) => ({
    id: r.id,
    number: r.number,
    runDate: r.runDate,
    horizon: `${r.horizonDays} days`,
    sources: r.sources || "-",
    demandCount: r.demandCount,
    purchaseCount: r.purchaseCount,
    makeCount: r.makeCount,
    lateCount: r.lateCount,
    purchaseValue: r.purchaseValue ?? 0,
    converted: r.convertedCount,
    status: r.status,
    createdBy: r.createdBy ?? "-",
    scope: r.project?.code ?? "Company-wide",
    search: [r.number, r.createdBy, r.sources, MRP_RUN_STATUS_LABEL[r.status], r.project?.code].filter(Boolean).join(" "),
  }));

  return (
    <div>
      <PageHeader
        title="MRP Runs"
        subtitle="Material requirements planning — what to buy and what to make to meet open orders, minimum stock and forecasts"
        actions={
          <div className="flex flex-wrap gap-2">
            <LinkButton href="/mrp/forecasts" label="Forecasts" variant="secondary" />
            {canWrite && <LinkButton href="/mrp/new?scope=project" label="Plan a project" variant="secondary" />}
            {canWrite && <LinkButton href="/mrp/new" label="New MRP run" />}
          </div>
        }
      />

      {latest && (
        <div className="mb-4">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-700">
              Latest plan <Link href={`/mrp/${latest.id}`} className="text-indigo-700 hover:underline">{latest.number}</Link>
              <span className="ml-2 font-normal text-slate-500">
                calculated {fmtDate(latest.runDate)} · {latest.horizonDays}-day horizon{latest.project ? ` · project ${latest.project.code}` : ""}
              </span>
            </h2>
          </div>
          <KpiGrid cols={vis.money ? 4 : 3} className={vis.money ? "xl:grid-cols-5" : "xl:grid-cols-4"}>
            <KpiCard label="Items planned" value={latest.purchaseCount + latest.makeCount} sub={`of ${latest.lineCount} items checked`} icon={<PackageSearch className="h-5 w-5" />} tone="blue" href={`/mrp/${latest.id}`} />
            <KpiCard label="Purchase lines" value={latest.purchaseCount} sub="to requisition" icon={<ShoppingCart className="h-5 w-5" />} tone="teal" href={`/mrp/${latest.id}?tab=purchase`} />
            <KpiCard label="Make lines" value={latest.makeCount} sub="to jobcards" icon={<Factory className="h-5 w-5" />} tone="violet" href={`/mrp/${latest.id}?tab=make`} />
            <KpiCard label="Late lines" value={latest.lateCount} sub="order date already passed" icon={<AlertTriangle className="h-5 w-5" />} tone={latest.lateCount ? "red" : "green"} href={`/mrp/${latest.id}?late=1`} />
            {vis.money && (
              <KpiCard label="Est. purchase value" value={fmtMoney(latest.purchaseValue ?? 0)} sub="planned qty × rate" icon={<IndianRupee className="h-5 w-5" />} tone="amber" href={`/mrp/${latest.id}?tab=purchase`} />
            )}
          </KpiGrid>
        </div>
      )}

      <div className="mb-4 rounded-xl bg-indigo-50/60 p-4 text-sm text-slate-600 ring-1 ring-indigo-100">
        <div className="flex items-start gap-3">
          <CalendarClock className="mt-0.5 h-5 w-5 shrink-0 text-indigo-600" aria-hidden />
          <div>
            <p className="font-medium text-slate-800">Plan first, order later</p>
            <p className="mt-0.5">
              A run is a snapshot: demand is netted against stock, open POs, requisitions and work in progress, level by level through the BOMs.
              Nothing is ordered or posted until you convert lines — purchase lines into one draft requisition, make lines into draft jobcards.
              Re-run whenever orders or stock change; the latest calculated plan is the one to convert from.
            </p>
          </div>
        </div>
      </div>

      {runs.length === 0 ? (
        <div className="rounded-xl bg-white p-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm font-medium text-slate-700">No MRP runs yet</p>
          <p className="mt-1 text-sm text-slate-500">Run MRP to see which materials to buy and which items to make for your open sales orders and minimum stock.</p>
          {canWrite && <div className="mt-4 flex justify-center"><LinkButton href="/mrp/new" label="New MRP run" /></div>}
        </div>
      ) : (
        <DataTable
          rows={rows}
          rowHrefPattern="/mrp/"
          searchKeys={["search"]}
          dateRangeKey="runDate"
          exportName="mrp-runs"
          pageSize={15}
          emptyText="No MRP runs match these filters."
          emptyAction={canWrite ? { href: "/mrp/new", label: "New MRP run" } : undefined}
          filters={[
            { key: "status", label: "Status", options: Object.entries(MRP_RUN_STATUS_LABEL).map(([value, label]) => ({ value, label })) },
            ...(projectCodes.length
              ? [{ key: "scope", label: "Scope", options: ["Company-wide", ...projectCodes].map((value) => ({ value, label: value })) }]
              : []),
          ]}
          columns={[
            { key: "number", label: "Run", type: "docnum" },
            { key: "runDate", label: "Date", type: "date" },
            { key: "scope", label: "Scope" },
            { key: "horizon", label: "Horizon" },
            { key: "sources", label: "Demand from" },
            { key: "demandCount", label: "Demand", type: "num" },
            { key: "purchaseCount", label: "Buy", type: "num" },
            { key: "makeCount", label: "Make", type: "num" },
            { key: "lateCount", label: "Late", type: "num" },
            ...(vis.money ? [{ key: "purchaseValue", label: "Est. purchase", type: "money" as const }] : []),
            { key: "converted", label: "Converted", type: "num" },
            { key: "createdBy", label: "Run by" },
            { key: "status", label: "Status", type: "status" },
          ]}
        />
      )}
    </div>
  );
}
