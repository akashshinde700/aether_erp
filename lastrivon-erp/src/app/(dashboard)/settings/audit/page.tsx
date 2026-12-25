import Link from "next/link";
import Form from "next/form";
import { Download, FilterX, ScrollText, Search } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { HttpError } from "@/lib/api";
import { PageHeader, th, td } from "@/components/ui";
import { fmtDateTime, todayISO } from "@/lib/format";
import { AuditActionChip, AuditChanges } from "@/components/AuditHistory";
import { actionLabel, auditActor, changedFieldsSummary } from "@/lib/auditView";
import { AUDIT_CSV_MAX, auditFilterOptions, entityLabel, listAuditLog, parseAuditFilters, type AuditFilters } from "@/server/api/auditLog";

export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;

const FILTER_KEYS = ["user", "entity", "entityId", "action", "from", "to", "q"] as const;

function queryString(filters: AuditFilters, extra: Record<string, string | number | undefined> = {}): string {
  const p = new URLSearchParams();
  for (const k of FILTER_KEYS) {
    const v = filters[k];
    if (v !== undefined && v !== "") p.set(k, String(v));
  }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

function daysAgo(n: number): string {
  const d = new Date(`${todayISO()}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

const inputCls = "w-full rounded-md border-0 bg-white px-2.5 py-1.5 text-sm text-slate-900 ring-1 ring-inset ring-slate-300 placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-indigo-500";

export default async function AuditLogPage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePageAccess("audit-log");
  const sp = await searchParams;
  let filters: AuditFilters = {};
  let filterError = "";
  try {
    filters = parseAuditFilters(sp);
  } catch (e) {
    filterError = e instanceof HttpError ? e.message : "Invalid filter";
  }
  const [data, options] = await Promise.all([listAuditLog(filters, user), auditFilterOptions()]);
  const active = FILTER_KEYS.some((k) => filters[k] !== undefined);
  const first = data.total ? (data.page - 1) * data.pageSize + 1 : 0;
  const last = Math.min(data.total, data.page * data.pageSize);
  // ?page= beyond the last page (a stale link, or rows filtered away since): say so instead of "nothing recorded".
  const pastEnd = data.rows.length === 0 && data.total > 0;
  const today = todayISO();
  const presets = [
    { label: "Today", from: today, to: today },
    { label: "Last 7 days", from: daysAgo(6), to: today },
    { label: "Last 30 days", from: daysAgo(29), to: today },
  ];
  const entityKnown = !filters.entity || options.entities.some((e) => e.value === filters.entity);
  const actionKnown = !filters.action || options.actions.some((a) => a.value === filters.action);

  return (
    <div>
      <PageHeader
        title="Audit log"
        subtitle="Who changed what, and when: every recorded action with its field changes. Times are IST."
        actions={
          <a href={`/api/audit-log${queryString(filters, { format: "csv" })}`} download
            className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"
            title={`Download the filtered log as CSV (up to ${AUDIT_CSV_MAX.toLocaleString("en-IN")} rows)`}>
            <Download className="h-4 w-4" /> Export CSV
          </a>
        }
      />

      <Form action="/settings/audit" className="mb-3 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
          <label className="block lg:col-span-2">
            <span className="mb-1 block text-xs font-medium text-slate-600">Search</span>
            <span className="relative block">
              <Search className="pointer-events-none absolute left-2 top-2 h-4 w-4 text-slate-400" />
              <input name="q" defaultValue={filters.q ?? ""} placeholder="Text in the changes, e-mail, entity…" className={`${inputCls} pl-8`} />
            </span>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">User</span>
            <select name="user" defaultValue={filters.user ?? ""} className={inputCls}>
              <option value="">Anyone</option>
              {filters.user && !options.users.some((u) => u.value === filters.user) && <option value={filters.user}>{filters.user}</option>}
              {options.users.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Record type</span>
            <select name="entity" defaultValue={filters.entity ?? ""} className={inputCls}>
              <option value="">All</option>
              {!entityKnown && filters.entity && <option value={filters.entity}>{entityLabel(filters.entity)}</option>}
              {options.entities.map((e) => <option key={e.value} value={e.value}>{e.label} ({e.count})</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Action</span>
            <select name="action" defaultValue={filters.action ?? ""} className={inputCls}>
              <option value="">All</option>
              {!actionKnown && filters.action && <option value={filters.action}>{filters.action}</option>}
              {options.actions.map((a) => <option key={a.value} value={a.value}>{actionLabel(a.value)} ({a.count})</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Record id</span>
            <input name="entityId" type="number" min={1} defaultValue={filters.entityId ?? ""} placeholder="Any" className={inputCls} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">From</span>
            <input name="from" type="date" defaultValue={filters.from ?? ""} max={today} className={inputCls} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">To</span>
            <input name="to" type="date" defaultValue={filters.to ?? ""} max={today} className={inputCls} />
          </label>
          <div className="flex items-end gap-2 lg:col-span-4">
            <button type="submit" className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-300">
              Apply filters
            </button>
            {active && (
              <Link href="/settings/audit" className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-sm text-slate-600 hover:bg-slate-100">
                <FilterX className="h-4 w-4" /> Clear
              </Link>
            )}
            <span className="ml-auto hidden flex-wrap gap-1 sm:flex" role="group" aria-label="Date presets">
              {presets.map((p) => {
                const on = filters.from === p.from && filters.to === p.to;
                return (
                  <Link key={p.label} href={`/settings/audit${queryString({ ...filters, page: undefined, from: p.from, to: p.to })}`}
                    aria-current={on ? "true" : undefined}
                    className={`rounded-full px-2.5 py-1 text-xs ${on ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>
                    {p.label}
                  </Link>
                );
              })}
            </span>
          </div>
        </div>
        {filterError && <p className="mt-2 rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700" role="alert">{filterError}. Showing the unfiltered log.</p>}
      </Form>

      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600">
        <span>
          {pastEnd
            ? <><b>{data.total.toLocaleString("en-IN")}</b> entries; page {data.page.toLocaleString("en-IN")} is past the last page</>
            : data.total ? <>Showing <b>{first.toLocaleString("en-IN")}–{last.toLocaleString("en-IN")}</b> of <b>{data.total.toLocaleString("en-IN")}</b> entries, newest first</> : "No entries"}
          {active && " (filtered)"}
        </span>
        <Pager filters={filters} page={data.page} pages={data.pages} />
      </div>

      <div className="overflow-x-auto rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="w-full min-w-[56rem] border-collapse">
          <thead>
            <tr>
              <th className={th}>Time (IST)</th>
              <th className={th}>User</th>
              <th className={th}>Action</th>
              <th className={th}>Record</th>
              <th className={`${th} w-[44%]`}>Changes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.rows.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-10 text-center">
                  <ScrollText className="mx-auto mb-2 h-6 w-6 text-slate-300" />
                  {pastEnd ? (
                    <>
                      <p className="text-sm text-slate-500">There are only {data.pages.toLocaleString("en-IN")} page{data.pages === 1 ? "" : "s"} of entries{active ? " for these filters" : ""}.</p>
                      <Link href={`/settings/audit${queryString(filters, { page: data.pages })}`} className="mt-2 inline-block text-sm font-medium text-indigo-600 hover:underline">Go to the last page</Link>
                    </>
                  ) : (
                    <>
                      <p className="text-sm text-slate-500">{active ? "No audit entries match these filters." : "Nothing has been recorded yet."}</p>
                      {active && <Link href="/settings/audit" className="mt-2 inline-block text-sm font-medium text-indigo-600 hover:underline">Clear the filters</Link>}
                    </>
                  )}
                </td>
              </tr>
            )}
            {data.rows.map((r) => {
              const fields = r.diff ? Object.keys(r.diff) : [];
              const summary = fields.length
                ? changedFieldsSummary(r.diff)
                : r.truncated ? "Long details (truncated)" : r.details !== null && r.details !== undefined ? "Details" : "";
              return (
                <tr key={r.id} className="align-top hover:bg-slate-50/60" data-testid="audit-row">
                  <td className={`${td} whitespace-nowrap tabular-nums`}><time dateTime={r.at}>{fmtDateTime(r.at)}</time></td>
                  <td className={td}>
                    <span className="block font-medium text-slate-800">{auditActor(r)}</span>
                    {r.user.name && r.user.email && <span className="block text-[11px] text-slate-400">{r.user.email}</span>}
                    {r.ip && <span className="block text-[11px] text-slate-300">{r.ip}</span>}
                  </td>
                  <td className={td}><AuditActionChip action={r.action} /></td>
                  <td className={td}>
                    <span className="block text-slate-800">{r.entityLabel}</span>
                    {r.record ? (
                      <span className="flex flex-wrap gap-x-2 text-[11px]">
                        {r.record.href
                          ? <Link href={r.record.href} className="text-indigo-600 hover:underline">#{r.record.id}</Link>
                          : <span className="text-slate-500">#{r.record.id}</span>}
                        {r.record.historyHref && <Link href={r.record.historyHref} className="text-slate-500 hover:text-indigo-600 hover:underline">history</Link>}
                      </span>
                    ) : r.entityId ? <span className="text-[11px] text-slate-500">#{r.entityId}</span> : null}
                  </td>
                  <td className={td}>
                    {summary ? (
                      <details className="group">
                        <summary className="cursor-pointer select-none text-xs text-slate-600 marker:text-slate-400 hover:text-indigo-700">
                          {fields.length ? `${fields.length} field${fields.length === 1 ? "" : "s"}: ` : ""}{summary}
                        </summary>
                        <div className="mt-1.5">
                          <AuditChanges diff={r.diff} details={r.details} truncated={r.truncated} refs={data.refs} />
                        </div>
                      </details>
                    ) : <span className="text-xs text-slate-300">—</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex justify-end"><Pager filters={filters} page={data.page} pages={data.pages} /></div>
      <p className="mt-3 text-[11px] text-slate-400">
        The log is append-only. Edits to parties, items and the company profile record each changed field; older entries
        (before field tracking) show the action only. Signed in as {user.name}.
      </p>
    </div>
  );
}

function Pager({ filters, page, pages }: { filters: AuditFilters; page: number; pages: number }) {
  if (pages <= 1 && page <= 1) return null;
  const link = (p: number, label: string, disabled: boolean) =>
    disabled
      ? <span className="rounded-md px-2.5 py-1 text-xs text-slate-300 ring-1 ring-slate-200">{label}</span>
      : <Link href={`/settings/audit${queryString(filters, { page: p })}`} className="rounded-md px-2.5 py-1 text-xs text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">{label}</Link>;
  return (
    <nav className="flex items-center gap-1.5" aria-label="Pages">
      {link(1, "Newest", page <= 1)}
      {link(page - 1, "‹ Newer", page <= 1)}
      <span className="px-1 text-xs text-slate-500">Page {page.toLocaleString("en-IN")} of {pages.toLocaleString("en-IN")}</span>
      {link(page + 1, "Older ›", page >= pages)}
    </nav>
  );
}
