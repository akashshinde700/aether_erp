import Link from "next/link";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { DataTable, type Col } from "@/components/DataTable";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { consumptionReport, type ConsumptionReport } from "@/server/api/storeConsumption";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const inputCls = "rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300";
const labelCls = "mb-1 block text-xs font-medium text-slate-600";

const DEPT_COLUMNS: Col[] = [
  { key: "department", label: "Department", type: "strong" },
  { key: "slips", label: "Issue slips", type: "num" },
  { key: "issuedValue", label: "Issued value", type: "money" },
  { key: "returnedValue", label: "Returned value", type: "money" },
  { key: "value", label: "Net consumption", type: "money" },
];
const ITEM_COLUMNS: Col[] = [
  { key: "department", label: "Department", type: "strong" },
  { key: "itemCode", label: "Item" },
  { key: "itemName", label: "Name" },
  { key: "uom", label: "Unit" },
  { key: "issued", label: "Issued", type: "qty" },
  { key: "returned", label: "Returned", type: "qty" },
  { key: "net", label: "Net consumed", type: "qty" },
  { key: "value", label: "Value", type: "money" },
];

/** Department-wise store consumption: CONSUMPTION issue slips at their issue valuation, net of returns. */
export default async function ConsumptionReportPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("reports");
  const sp = await searchParams;
  const today = todayISO();
  const rawTo = first(sp.to);
  const rawFrom = first(sp.from);
  const to = rawTo && ISO_DAY.test(rawTo) ? rawTo : today;
  const from = rawFrom && ISO_DAY.test(rawFrom) ? rawFrom : `${to.slice(0, 8)}01`;
  const departments = await prisma.department.findMany({ orderBy: { name: "asc" }, select: { id: true, code: true, name: true, isActive: true } });
  const departmentId = posInt(first(sp.departmentId));
  const dept = departmentId ? departments.find((d) => d.id === departmentId) : undefined;

  let data: ConsumptionReport | null = null;
  let error: string | null = null;
  try {
    data = await consumptionReport({ from, to, departmentId: dept?.id ?? null });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    error = e.message;
  }
  const csv = new URLSearchParams({ from, to, format: "csv" });
  if (dept) csv.set("departmentId", String(dept.id));
  const canIssue = can(user.role, "issue-slips", "write");

  return (
    <div className="space-y-5">
      <PageHeader
        title="Store Consumption"
        subtitle={`Stores issued to departments for consumption, net of returns · ${fmtDate(from)} to ${fmtDate(to)}`}
        actions={
          <div className="flex flex-wrap gap-2">
            {canIssue && (
              <Link href="/issue-slips/new?purpose=CONSUMPTION" className="rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">New consumption issue</Link>
            )}
            <a href={`/api/registers/consumption?${csv.toString()}`} download className="rounded-md bg-white px-3 py-2 text-sm font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">Export CSV</a>
          </div>
        }
      />

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div>
          <label htmlFor="sc-from" className={labelCls}>From</label>
          <input id="sc-from" type="date" name="from" defaultValue={from} className={inputCls} />
        </div>
        <div>
          <label htmlFor="sc-to" className={labelCls}>To</label>
          <input id="sc-to" type="date" name="to" defaultValue={to} className={inputCls} />
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="sc-dept" className={labelCls}>Department</label>
          <select id="sc-dept" name="departmentId" defaultValue={dept ? String(dept.id) : ""} className={`${inputCls} max-w-full`}>
            <option value="">All departments</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{`${d.code} · ${d.name}${d.isActive ? "" : " (inactive)"}`}</option>)}
          </select>
        </div>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show report</button>
        <Link href="/reports/consumption" className="px-1 py-2 text-sm font-medium text-indigo-700 hover:underline">Reset</Link>
      </form>

      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">{error}</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
            {[
              { label: "Issue slips", value: data.slips.toLocaleString("en-IN") },
              { label: "Departments", value: data.departments.length.toLocaleString("en-IN") },
              { label: "Net consumption", value: fmtMoney(data.total) },
            ].map((k) => (
              <div key={k.label} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{k.label}</div>
                <div className="mt-1 text-lg font-bold text-slate-900 tabular-nums">{k.value}</div>
              </div>
            ))}
          </div>
          <section aria-labelledby="sc-depts" className="space-y-2">
            <h2 id="sc-depts" className="text-sm font-semibold text-slate-800">By department</h2>
            <DataTable
              rows={data.departments.map((d) => ({ ...d, id: String(d.departmentId ?? "none") }))}
              columns={DEPT_COLUMNS}
              pageSize={25}
              exportName={`consumption-departments-${from}-to-${to}`}
              emptyText="No store issues for consumption in this period."
              emptyAction={canIssue ? { href: "/issue-slips/new?purpose=CONSUMPTION", label: "Issue stores to a department" } : undefined}
            />
          </section>
          <section aria-labelledby="sc-items" className="space-y-2">
            <h2 id="sc-items" className="text-sm font-semibold text-slate-800">By department and item</h2>
            <DataTable
              rows={data.items.map((r) => ({ ...r, id: `${r.departmentId ?? "none"}:${r.itemId}`, uom: r.uom ?? "-" }))}
              columns={ITEM_COLUMNS}
              pageSize={50}
              exportName={`consumption-items-${from}-to-${to}`}
              searchKeys={["department", "itemCode", "itemName"]}
              searchPlaceholder="Search department or item"
              emptyText="No items consumed in this period."
            />
          </section>
          <p className="text-xs text-slate-500">
            Consumption issues post Dr Stores &amp; Consumables / Cr Stock at the item&apos;s valuation rate on the issue date; unused stock returned when the slip is closed reverses
            at the same rate. Cancelled slips are left out; production issues (to a bay against a jobcard) are not part of this report.
          </p>
        </>
      )}
    </div>
  );
}
