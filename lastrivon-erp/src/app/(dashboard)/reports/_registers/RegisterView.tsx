import Link from "next/link";
import { DataTable, type Col } from "@/components/DataTable";
import { PageHeader } from "@/components/ui";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { fyOf, fyRange, getControls } from "@/lib/controls";
import type { RegisterRow, RegisterSummary } from "@/server/api/registers";

export type RegisterSearch = Record<string, string | string[] | undefined>;
export const firstParam = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const inputCls = "rounded-md border-0 bg-white px-3 py-2 text-sm ring-1 ring-slate-300";
const labelCls = "mb-1 block text-xs font-medium text-slate-600";
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => isoOf(new Date(new Date(`${day}T00:00:00.000Z`).getTime() + n * 86_400_000));

export type RegisterViewProps = {
  kind: "sales" | "purchase";
  title: string;
  subtitle: string;
  path: string;
  from: string;
  to: string;
  group: string;
  groups: { value: string; label: string }[];
  groupLabel: string;
  rows: RegisterRow[];
  summary: RegisterSummary | null;
  error: string | null;
  note: string;
  links: { href: string; label: string }[];
};

/** Shared layout of the sales and purchase registers: period + grouping form, totals, grouped rows, CSV. */
export async function RegisterView(p: RegisterViewProps) {
  const controls = await getControls();
  const today = todayISO();
  const thisMonth = `${today.slice(0, 8)}01`;
  const lastMonthEnd = addDays(thisMonth, -1);
  const fy = fyRange(fyOf(today, controls.fyStartMonth), controls.fyStartMonth);
  const lastFy = fyRange(fyOf(addDays(isoOf(fy.from), -1), controls.fyStartMonth), controls.fyStartMonth);
  const presets = [
    { label: "This month", from: thisMonth, to: today },
    { label: "Last month", from: `${lastMonthEnd.slice(0, 8)}01`, to: lastMonthEnd },
    { label: `FY ${fy.label} to date`, from: isoOf(fy.from), to: today },
    { label: `FY ${lastFy.label}`, from: isoOf(lastFy.from), to: isoOf(lastFy.to) },
  ];
  const href = (f: string, t: string) => `${p.path}?${new URLSearchParams({ from: f, to: t, group: p.group }).toString()}`;
  const csv = `/api/registers/${p.kind}?${new URLSearchParams({ from: p.from, to: p.to, group: p.group, format: "csv" }).toString()}`;
  const docLabel = p.kind === "sales" ? "Invoices" : "Bills";
  const columns: Col[] = [
    { key: "label", label: p.groupLabel, type: "strong" },
    { key: "sub", label: "Details" },
    { key: "docs", label: docLabel, type: "num" },
    ...(p.kind === "sales" ? [{ key: "notes", label: "Notes", type: "num" } as Col] : []),
    { key: "qty", label: "Qty", type: "qty" },
    { key: "taxable", label: "Taxable", type: "money" },
    { key: "cgst", label: "CGST", type: "money" },
    { key: "sgst", label: "SGST", type: "money" },
    { key: "igst", label: "IGST", type: "money" },
    { key: "total", label: "Total", type: "money" },
    ...(p.kind === "purchase" ? [{ key: "rcmTaxable", label: "RCM taxable", type: "money" } as Col, { key: "rcm", label: "RCM" } as Col] : []),
  ];
  const rows = p.rows.map((r) => ({
    ...r,
    id: r.key,
    sub: r.sub || "-",
    rcm: (r.rcmBills ?? 0) > 0 ? `Yes · ${r.rcmBills} bill${r.rcmBills === 1 ? "" : "s"}` : "-",
  }));
  const s = p.summary;
  const kpis = s
    ? [
      { label: docLabel, value: s.docs.toLocaleString("en-IN") },
      ...(p.kind === "sales" ? [{ label: "Credit / debit notes", value: s.notes.toLocaleString("en-IN") }] : [{ label: "Reverse-charge bills", value: (s.rcmBills ?? 0).toLocaleString("en-IN") }]),
      { label: "Taxable value", value: fmtMoney(s.taxable) },
      { label: "CGST + SGST", value: fmtMoney(s.cgst + s.sgst) },
      { label: "IGST", value: fmtMoney(s.igst) },
      { label: "Total (taxable + GST)", value: fmtMoney(s.total) },
    ]
    : [];

  return (
    <div className="space-y-5">
      <PageHeader
        title={p.title}
        subtitle={`${p.subtitle} · ${fmtDate(p.from)} to ${fmtDate(p.to)}`}
        actions={
          <div className="flex flex-wrap gap-2">
            {p.links.map((l) => (
              <Link key={l.href} href={l.href} className="rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">{l.label}</Link>
            ))}
            <a href={csv} download className="rounded-md bg-white px-3 py-2 text-sm font-medium text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50">Export CSV</a>
          </div>
        }
      />

      <form method="get" className="flex flex-wrap items-end gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div>
          <label htmlFor={`${p.kind}-reg-from`} className={labelCls}>From</label>
          <input id={`${p.kind}-reg-from`} type="date" name="from" defaultValue={p.from} className={inputCls} />
        </div>
        <div>
          <label htmlFor={`${p.kind}-reg-to`} className={labelCls}>To</label>
          <input id={`${p.kind}-reg-to`} type="date" name="to" defaultValue={p.to} className={inputCls} />
        </div>
        <div>
          <label htmlFor={`${p.kind}-reg-group`} className={labelCls}>Group by</label>
          <select id={`${p.kind}-reg-group`} name="group" defaultValue={p.group} className={inputCls}>
            {p.groups.map((g) => <option key={g.value} value={g.value}>{g.label}</option>)}
          </select>
        </div>
        <button className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700">Show register</button>
        <Link href={p.path} className="px-1 py-2 text-sm font-medium text-indigo-700 hover:underline">Reset</Link>
      </form>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-slate-500">Period:</span>
        {presets.map((pr) => {
          const active = pr.from === p.from && pr.to === p.to;
          return (
            <Link key={pr.label} href={href(pr.from, pr.to)}
              className={`rounded-full px-2.5 py-1 font-medium ring-1 ${active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-700 ring-slate-300 hover:bg-slate-50"}`}>
              {pr.label}
            </Link>
          );
        })}
      </div>

      {p.error && <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">{p.error}</p>}

      {s && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
            {kpis.map((k) => (
              <div key={k.label} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{k.label}</div>
                <div className="mt-1 text-lg font-bold text-slate-900 tabular-nums">{k.value}</div>
              </div>
            ))}
          </div>
          {p.kind === "sales" && (
            <p className="text-xs text-slate-600">
              Invoiced taxable {fmtMoney(s.invoicedTaxable ?? 0)} − credit notes {fmtMoney(s.creditTaxable ?? 0)} + debit notes {fmtMoney(s.debitTaxable ?? 0)} = net taxable {fmtMoney(s.taxable)}.
              {Math.abs(s.roundOff ?? 0) >= 0.01 ? ` Invoice round-off in the period: ${fmtMoney(s.roundOff ?? 0)} (not in the totals above).` : ""}
            </p>
          )}
          <DataTable
            rows={rows}
            columns={columns}
            pageSize={50}
            exportName={`${p.kind}-register-${p.group}-${p.from}-to-${p.to}`}
            searchKeys={["label", "sub"]}
            searchPlaceholder={`Search ${p.groupLabel.toLowerCase()}`}
            emptyText="Nothing was booked in this period."
          />
          <p className="text-xs text-slate-500">{p.note}</p>
        </>
      )}
    </div>
  );
}
