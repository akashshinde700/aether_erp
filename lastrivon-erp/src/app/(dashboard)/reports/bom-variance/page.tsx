import Link from "next/link";
import { prisma } from "@/lib/db";
import { HttpError, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader } from "@/components/ui";
import { DataTable, type Col } from "@/components/DataTable";
import { fmtDate, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { fyOf, fyRange, getControls } from "@/lib/controls";
import {
  addDays, bomVariance, isIsoDay, monthStart, VARIANCE_STATUS_LABELS,
  type BomVarianceReport, type VarianceGroup, type VarianceLineStatus,
} from "@/lib/stockReports";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const idParam = (v: string | string[] | undefined) => {
  const id = posInt(first(v));
  return id && id <= 2_147_483_647 ? id : null;
};
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const pct = (n: number | null) => (n == null ? "-" : `${n > 0 ? "+" : ""}${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`);
const JOB_TYPE_LABELS = { JOBCARD: "Jobcard", BATCH: "Production batch", SLIP: "Issue slip" } as const;
const STATUS_ORDER: VarianceLineStatus[] = ["OVER", "NOT_IN_BOM", "UNDER", "NOT_CONSUMED", "NO_OUTPUT", "WITHIN"];

const inputCls = "rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300";
const labelCls = "mb-1 block text-xs font-medium text-slate-600";

function GroupPanel({ title, groups, emptyText }: { title: string; groups: VarianceGroup[]; emptyText: string }) {
  return (
    <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">{title}</div>
      <table className="w-full border-collapse">
        <thead>
          <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
            <th className="px-3 py-2 text-left">Name</th>
            <th className="px-3 py-2 text-right">Jobs</th>
            <th className="px-3 py-2 text-right">Output</th>
            <th className="px-3 py-2 text-right">Standard</th>
            <th className="px-3 py-2 text-right">Actual</th>
            <th className="px-3 py-2 text-right">Wastage</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {groups.length === 0 && <tr><td colSpan={6} className="px-3 py-6 text-center text-sm text-slate-400">{emptyText}</td></tr>}
          {groups.map((g) => (
            <tr key={g.key} className="hover:bg-indigo-50/30">
              <td className="px-3 py-2 text-sm">
                {g.href ? <Link href={g.href} className="font-medium text-indigo-700 hover:underline">{g.label}</Link> : <span className="text-slate-700">{g.label}</span>}
              </td>
              <td className="px-3 py-2 text-right text-sm tabular-nums">{g.jobs}</td>
              <td className="px-3 py-2 text-right text-sm tabular-nums">{g.output == null ? "-" : fmtQty(g.output)}</td>
              <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(g.standardValue)}</td>
              <td className="px-3 py-2 text-right text-sm tabular-nums">{fmtMoney(g.actualValue)}</td>
              <td className={`px-3 py-2 text-right text-sm font-semibold tabular-nums ${(g.wastagePct ?? 0) > 0 ? "text-rose-700" : "text-emerald-700"}`}>{pct(g.wastagePct)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** BOM standard against actual consumption (production + shop-floor), with wastage against the BOM scrap %. */
export default async function BomVariancePage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requirePageAccess("reports");
  const canProduce = can(user.role, "production", "write");
  const sp = await searchParams;
  const today = todayISO();
  const controls = await getControls();
  const fy = fyRange(fyOf(today, controls.fyStartMonth), controls.fyStartMonth);
  const allTime = first(sp.period) === "all";
  const rawFrom = first(sp.from);
  const rawTo = first(sp.to);
  const to = allTime ? null : isIsoDay(rawTo) ? rawTo : today;
  const from = allTime ? null : isIsoDay(rawFrom) ? rawFrom : isoOf(fy.from);
  const ignoredDates = !allTime && Boolean((rawFrom && !isIsoDay(rawFrom)) || (rawTo && !isIsoDay(rawTo)));

  const jobcardId = idParam(sp.jobcardId);
  const projectId = idParam(sp.projectId);
  const itemId = idParam(sp.itemId);
  const [jobcards, projects, finished] = await Promise.all([
    prisma.jobcard.findMany({
      where: { OR: [{ status: { not: "CANCELLED" } }, ...(jobcardId ? [{ id: jobcardId }] : [])] },
      orderBy: { id: "desc" }, take: 300, select: { id: true, number: true, itemDescription: true },
    }),
    prisma.project.findMany({ orderBy: { code: "desc" }, take: 300, select: { id: true, code: true, name: true } }),
    prisma.item.findMany({ where: { type: { in: ["FINISHED", "SEMI_FINISHED"] } }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
  ]);
  const jobcard = jobcardId ? jobcards.find((j) => j.id === jobcardId) ?? await prisma.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, number: true, itemDescription: true } }) : null;
  const project = projectId ? projects.find((p) => p.id === projectId) ?? await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, code: true, name: true } }) : null;
  const fg = itemId ? finished.find((i) => i.id === itemId) : undefined;
  if (jobcard && !jobcards.some((j) => j.id === jobcard.id)) jobcards.unshift(jobcard);
  if (project && !projects.some((p) => p.id === project.id)) projects.unshift(project);

  let data: BomVarianceReport | null = null;
  let error: string | null = null;
  try {
    data = await bomVariance({ from, to, jobcardId: jobcard?.id ?? null, projectId: project?.id ?? null, itemId: fg?.id ?? null });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    error = e.message;
  }

  const keep = new URLSearchParams();
  if (jobcard) keep.set("jobcardId", String(jobcard.id));
  if (project) keep.set("projectId", String(project.id));
  if (fg) keep.set("itemId", String(fg.id));
  const periodHref = (f: string | null, t: string | null) => {
    const p = new URLSearchParams(keep);
    if (f && t) { p.set("from", f); p.set("to", t); } else p.set("period", "all");
    return `/reports/bom-variance?${p.toString()}`;
  };
  const thisMonth = monthStart(today);
  const lastMonthEnd = addDays(thisMonth, -1);
  const presets = [
    { label: "This month", from: thisMonth, to: today },
    { label: "Last month", from: monthStart(lastMonthEnd), to: lastMonthEnd },
    { label: `FY ${fy.label} to date`, from: isoOf(fy.from), to: today },
    { label: "All time", from: null, to: null },
  ];
  const csvParams = new URLSearchParams(keep);
  if (from && to) { csvParams.set("from", from); csvParams.set("to", to); }
  csvParams.set("format", "csv");

  const jobColumns: Col[] = [
    { key: "jobNo", label: "Job", type: "docnum" },
    { key: "jobType", label: "Type" },
    { key: "finished", label: "Finished item" },
    { key: "project", label: "Project" },
    { key: "output", label: "Good output", type: "qty" },
    { key: "batches", label: "Batches", type: "num" },
    { key: "standardValue", label: "Standard", type: "money" },
    { key: "actualValue", label: "Actual", type: "money" },
    { key: "varianceValue", label: "Over allowance", type: "money" },
    { key: "wastage", label: "Wastage" },
    { key: "overLines", label: "Lines over", type: "num" },
    { key: "notes", label: "Notes" },
  ];
  const jobRows = (data?.jobs ?? []).map((j) => ({
    id: j.jobKey,
    href: j.jobHref,
    jobNo: j.jobNo,
    jobType: JOB_TYPE_LABELS[j.jobType],
    finished: j.finishedCode ? `${j.finishedCode} · ${j.finishedName ?? ""}` : "-",
    project: j.projectCode ?? "-",
    output: j.output,
    batches: j.batches,
    standardValue: j.standardValue,
    actualValue: j.actualValue,
    varianceValue: j.varianceValue,
    wastage: pct(j.wastagePct),
    overLines: j.overLines,
    notes: [j.noOutput ? "Consumed with no good output in the period" : "", ...j.warnings].filter(Boolean).join(" · ") || "-",
  }));

  const lineColumns: Col[] = [
    { key: "jobNo", label: "Job", type: "docnum" },
    { key: "component", label: "Component", type: "strong" },
    { key: "uom", label: "Unit" },
    { key: "standardQty", label: "Standard", type: "qty" },
    { key: "scrapPct", label: "Scrap allowance", type: "pct" },
    { key: "allowedQty", label: "Allowed", type: "qty" },
    { key: "productionQty", label: "Production consumed", type: "qty" },
    { key: "bayQty", label: "Shop-floor consumed", type: "qty" },
    { key: "actualQty", label: "Actual", type: "qty" },
    { key: "varianceQty", label: "Over allowance", type: "qty" },
    { key: "wastage", label: "Wastage" },
    { key: "statusLabel", label: "Result", exportKey: "status" },
    { key: "varianceValue", label: "Variance value", type: "money" },
  ];
  const lineRows = (data?.lines ?? []).map((l) => ({
    id: l.key,
    href: l.jobHref,
    jobNo: l.jobNo,
    component: `${l.componentCode} · ${l.componentName}`,
    uom: l.uom ?? "-",
    standardQty: l.standardQty,
    scrapPct: l.scrapPct,
    allowedQty: l.allowedQty,
    productionQty: l.productionQty,
    bayQty: l.bayQty,
    actualQty: l.actualQty,
    varianceQty: l.varianceQty,
    wastage: pct(l.wastagePct),
    status: l.status,
    statusLabel: VARIANCE_STATUS_LABELS[l.status],
    varianceValue: l.varianceValue,
  }));
  const statusCount = new Map<VarianceLineStatus, number>();
  for (const l of data?.lines ?? []) statusCount.set(l.status, (statusCount.get(l.status) ?? 0) + 1);
  const statusFilter = {
    key: "status",
    label: "Result",
    options: STATUS_ORDER.filter((s) => statusCount.has(s)).map((s) => ({ value: s, label: `${VARIANCE_STATUS_LABELS[s]} (${statusCount.get(s)})` })),
  };

  const t = data?.totals;
  return (
    <div className="space-y-5">
      <PageHeader
        title="BOM Variance"
        subtitle={`BOM standard for the good output against material actually consumed · ${from && to ? `${fmtDate(from)} to ${fmtDate(to)}` : "all time"}`}
        actions={<a href={`/api/stock-reports/bom-variance?${csvParams.toString()}`} download className="rounded-md bg-white px-3 py-2 text-sm font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">Export CSV</a>}
      />

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div>
          <label htmlFor="bv-from" className={labelCls}>From</label>
          <input id="bv-from" type="date" name="from" defaultValue={from ?? ""} className={inputCls} />
        </div>
        <div>
          <label htmlFor="bv-to" className={labelCls}>To</label>
          <input id="bv-to" type="date" name="to" defaultValue={to ?? ""} className={inputCls} />
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="bv-jobcard" className={labelCls}>Jobcard</label>
          <select id="bv-jobcard" name="jobcardId" defaultValue={jobcard ? String(jobcard.id) : ""} className={`${inputCls} max-w-full`}>
            <option value="">All jobcards</option>
            {jobcards.map((j) => <option key={j.id} value={j.id}>{j.number} · {j.itemDescription.slice(0, 40)}</option>)}
          </select>
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="bv-project" className={labelCls}>Project</label>
          <select id="bv-project" name="projectId" defaultValue={project ? String(project.id) : ""} className={`${inputCls} max-w-full`}>
            <option value="">All projects</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
          </select>
        </div>
        <div className="min-w-0 max-w-full">
          <label htmlFor="bv-item" className={labelCls}>Finished item</label>
          <select id="bv-item" name="itemId" defaultValue={fg ? String(fg.id) : ""} className={`${inputCls} max-w-full`}>
            <option value="">All items</option>
            {finished.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
          </select>
        </div>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show variance</button>
        <Link href="/reports/bom-variance" className="px-1 py-2 text-sm font-medium text-indigo-700 hover:underline">Reset</Link>
      </form>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-slate-500">Period:</span>
        {presets.map((p) => {
          const active = p.from === from && p.to === to;
          return (
            <Link key={p.label} href={periodHref(p.from, p.to)}
              className={`rounded-full px-2.5 py-1 font-medium ring-1 ${active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50"}`}>
              {p.label}
            </Link>
          );
        })}
      </div>

      {ignoredDates && <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">A date in the link was not a valid YYYY-MM-DD day and was replaced by the default period.</p>}
      {error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">{error}</p>}

      {data && t && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {[
              { label: "Jobs", value: t.jobs.toLocaleString("en-IN"), tone: "text-slate-900" },
              { label: "Standard value", value: fmtMoney(t.standardValue), tone: "text-slate-900" },
              { label: "Actual (against output)", value: fmtMoney(t.actualValue), tone: "text-slate-900" },
              { label: "Over allowance", value: fmtMoney(t.varianceValue), tone: t.varianceValue > 0 ? "text-rose-700" : "text-emerald-700" },
              { label: "Wastage vs standard", value: pct(t.wastagePct), tone: (t.wastagePct ?? 0) > 0 ? "text-rose-700" : "text-emerald-700" },
            ].map((k) => (
              <div key={k.label} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{k.label}</div>
                <div className={`mt-1 text-lg font-bold tabular-nums ${k.tone}`}>{k.value}</div>
              </div>
            ))}
          </div>
          {t.noOutputValue > 0 && (
            <p className="rounded-md bg-sky-50 px-3 py-2 text-sm text-sky-800 ring-1 ring-sky-200">
              {fmtMoney(t.noOutputValue)} of material was consumed by {t.noOutputJobs} {t.noOutputJobs === 1 ? "job" : "jobs"} with no good output in this period
              (work in progress, or output recorded in another period). It is listed as &ldquo;{VARIANCE_STATUS_LABELS.NO_OUTPUT}&rdquo; and is not compared with a standard.
            </p>
          )}

          <section aria-labelledby="bv-jobs" className="space-y-2">
            <h2 id="bv-jobs" className="text-sm font-semibold text-slate-800">Jobs</h2>
            <DataTable rows={jobRows} columns={jobColumns} rowHrefKey="href" pageSize={10} syncUrl={false}
              emptyAction={canProduce ? { href: "/production/new", label: "Record production" } : undefined}
              exportName="bom-variance-jobs" emptyText="No production output or material consumption for this filter and period." />
          </section>

          <section aria-labelledby="bv-lines" className="space-y-2">
            <h2 id="bv-lines" className="text-sm font-semibold text-slate-800">
              Components <span className="font-normal text-slate-500">· {t.lines} lines, {t.overLines} over the scrap allowance</span>
            </h2>
            <DataTable rows={lineRows} columns={lineColumns} rowHrefKey="href" pageSize={25} syncUrl={false}
              filters={statusFilter.options.length > 1 ? [statusFilter] : undefined}
              exportName="bom-variance-lines" emptyText="No component lines for this filter and period." />
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <GroupPanel title="By finished item" groups={data.byFinishedItem} emptyText="No finished output in the period." />
            <GroupPanel title="By project" groups={data.byProject} emptyText="No project-linked jobs in the period." />
          </div>

          <p className="text-xs text-slate-500">
            Actual = production consumption (including rework) + material consumed from issue slips on the shop floor.
            Moving material to the shop floor (issue slips and their returns) is not consumption, so nothing is counted twice.
            Standard = the BOM requirement for the good output of the completed batches; allowed adds the BOM line scrap %.
            Wastage % = (actual − standard) ÷ standard. Values use today&apos;s unit value of each component.
            Consumption by a job with no good output in the period is shown as &ldquo;{VARIANCE_STATUS_LABELS.NO_OUTPUT}&rdquo; and left out of the variance and the roll-ups.
          </p>
        </>
      )}
    </div>
  );
}
