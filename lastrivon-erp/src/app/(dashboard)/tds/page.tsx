import Link from "next/link";
import { Clock, Download, HandCoins, Percent, Scale, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtMoney } from "@/lib/format";
import { quarterLabel, recentFinancialYears } from "@/lib/tds";
import { glCheck, parseTdsFilters, registerRows, sectionSummary, tdsFilterOptions, tdsKpis } from "@/server/api/tds";
import { DataTable } from "@/components/DataTable";
import { Badge, Card, PageHeader, td, th } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { TdsDisclaimer, TdsTabs } from "@/components/tds/TdsTabs";
import { TdsFilterBar } from "@/components/tds/TdsFilterBar";

export const dynamic = "force-dynamic";

const STATUS_OPTIONS = [
  { value: "", label: "Active (not reversed)" },
  { value: "PENDING_DEPOSIT", label: "Pending deposit" },
  { value: "DEPOSITED", label: "Deposited" },
  { value: "CANCELLED", label: "Reversed" },
  { value: "ALL", label: "All" },
];

export default async function TdsRegisterPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("tds");
  const sp = await searchParams;
  const now = new Date();
  const f = parseTdsFilters(sp, now);
  const [rows, kpis, gl, options] = await Promise.all([registerRows(f, now), tdsKpis(now), glCheck(), tdsFilterOptions()]);
  const summary = sectionSummary(rows);
  const canWrite = can(user.role, "tds", "write");
  const years = [...new Set([f.fy, ...recentFinancialYears(now, 3)])].sort().reverse();

  const qs = new URLSearchParams({ fy: f.fy });
  if (f.quarter) qs.set("quarter", String(f.quarter));
  if (f.sectionId) qs.set("section", String(f.sectionId));
  if (f.partyId) qs.set("party", String(f.partyId));
  if (f.status) qs.set("status", f.status);

  const active = rows.filter((r) => r.status !== "CANCELLED");
  const totals = {
    base: active.reduce((s, r) => s + r.baseAmount, 0),
    tds: active.reduce((s, r) => s + r.amount, 0),
    pending: active.filter((r) => r.status === "PENDING_DEPOSIT").reduce((s, r) => s + r.amount, 0),
    deposited: active.filter((r) => r.status === "DEPOSITED").reduce((s, r) => s + r.amount, 0),
  };

  const data = rows.map((r) => ({
    id: r.id,
    number: r.number,
    date: r.date,
    partyName: r.partyName,
    panNo: r.panNo ?? "No PAN",
    deducteeType: r.deducteeTypeLabel,
    sectionCode: r.sectionCode,
    refNo: r.refNo ?? "-",
    refHref: r.refHref,
    baseAmount: r.baseAmount,
    rate: r.rate,
    amount: r.amount,
    status: r.status,
    statusCell: <Badge status={r.overdue ? "OVERDUE" : r.status} label={r.overdue ? "Deposit overdue" : r.status === "CANCELLED" ? "Reversed" : undefined} />,
    dueDate: r.dueDate,
    interest: r.interest,
    challanNo: r.challanNo ?? "-",
    certificateNo: r.certificateNo ?? "-",
  }));

  return (
    <div>
      <PageHeader
        title="TDS"
        subtitle="Tax deducted at source on supplier bills: register, deposits, quarterly returns and TDS deducted by customers"
        actions={
          <a href={`/api/tds/export/register?${qs.toString()}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <Download className="h-4 w-4" aria-hidden="true" /> Register CSV
          </a>
        }
      />
      <TdsTabs active="register" />

      <KpiGrid cols={4} className="mb-5">
        <KpiCard label={`Deducted · ${quarterLabel(kpis.quarter)}`} value={fmtMoney(kpis.deductedThisQuarter)} sub={`${kpis.deductedThisQuarterCount} deduction(s) · FY ${kpis.financialYear}`} icon={<Percent className="h-4 w-4" />} tone="blue" />
        <KpiCard label="Pending deposit" value={fmtMoney(kpis.pendingDeposit)} sub={`${kpis.pendingCount} deduction(s) waiting for a challan`} icon={<Clock className="h-4 w-4" />} tone="amber" href="/tds/challans" />
        <KpiCard label="Deposit overdue" value={fmtMoney(kpis.overdue)} sub={kpis.overdueCount ? `${kpis.overdueCount} overdue · interest so far about ${fmtMoney(kpis.overdueInterest)}` : "Nothing overdue"} icon={<TriangleAlert className="h-4 w-4" />} tone={kpis.overdueCount ? "red" : "green"} href="/tds/challans" />
        <KpiCard label="TDS receivable this year" value={fmtMoney(kpis.receivableThisYear)} sub={`${kpis.form16aPending} Form 16A pending`} icon={<HandCoins className="h-4 w-4" />} tone="violet" href="/tds/receivable" />
      </KpiGrid>

      <Card title="Ledger check" className="mb-5" actions={<Scale className="h-4 w-4 text-slate-400" aria-hidden="true" />}>
        <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <div className="text-slate-500">TDS Payable (2240) balance</div>
            <div className="font-semibold tabular-nums text-slate-900">{fmtMoney(gl.payable.ledger)}</div>
            <div className={gl.payable.difference ? "text-xs text-amber-700" : "text-xs text-emerald-700"}>
              {gl.payable.difference
                ? `Differs from the ${fmtMoney(gl.payable.register)} pending in the register by ${fmtMoney(gl.payable.difference)} (manual journals to TDS Payable; TDS on bills and supplier advances is in the register)`
                : `Matches the ${gl.payable.count} deduction(s) pending deposit`}
            </div>
          </div>
          <div>
            <div className="text-slate-500">TDS Receivable (1310) balance</div>
            <div className="font-semibold tabular-nums text-slate-900">{fmtMoney(gl.receivable.ledger)}</div>
            <div className={gl.receivable.difference ? "text-xs text-amber-700" : "text-xs text-emerald-700"}>
              {gl.receivable.difference
                ? `Differs from the ${fmtMoney(gl.receivable.register)} recorded from customers by ${fmtMoney(gl.receivable.difference)} (TDS on advances, claims or manual journals)`
                : `Matches the ${gl.receivable.count} customer TDS entr${gl.receivable.count === 1 ? "y" : "ies"}`}
            </div>
          </div>
        </div>
      </Card>

      <TdsFilterBar
        years={years} fy={f.fy} quarter={f.quarter}
        sections={options.sections.map((s) => ({ value: String(s.id), label: `${s.code} · ${s.name}` }))} sectionId={f.sectionId}
        parties={options.parties.map((p) => ({ value: String(p.id), label: `${p.name} (${p.code})` }))} partyId={f.partyId}
        statuses={STATUS_OPTIONS} status={f.status}
      />

      <DataTable
        rows={data}
        searchKeys={["number", "partyName", "panNo", "refNo", "sectionCode", "challanNo", "certificateNo"]}
        rowHrefKey="refHref"
        exportName={`tds-register-${f.fy}`}
        emptyText={`No TDS deductions in FY ${f.fy}${f.quarter ? ` ${quarterLabel(f.quarter)}` : ""} for these filters.`}
        emptyAction={canWrite ? { href: "/vendor-bills", label: "Open vendor bills" } : undefined}
        columns={[
          { key: "number", label: "TDS no.", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "partyName", label: "Deductee", type: "strong" },
          { key: "panNo", label: "PAN" },
          { key: "sectionCode", label: "Section" },
          { key: "refNo", label: "Against" },
          { key: "baseAmount", label: "Base", type: "money" },
          { key: "rate", label: "Rate", type: "pct" },
          { key: "amount", label: "TDS", type: "money" },
          { key: "statusCell", label: "Status", exportKey: "status" },
          { key: "dueDate", label: "Due", type: "date" },
          { key: "challanNo", label: "Challan" },
          { key: "certificateNo", label: "Form 16A" },
        ]}
      />
      <p className="mt-2 text-right text-xs text-slate-500">
        {active.length} deduction(s) · base {fmtMoney(totals.base)} · TDS <span className="font-semibold text-slate-700">{fmtMoney(totals.tds)}</span> · pending {fmtMoney(totals.pending)} · deposited {fmtMoney(totals.deposited)}
      </p>

      <Card
        title={`Section-wise summary · FY ${f.fy}${f.quarter ? ` · ${quarterLabel(f.quarter)}` : ""}`}
        className="mt-5"
        actions={<a href={`/api/tds/export/sections?${qs.toString()}`} className="text-xs font-medium text-indigo-600 hover:text-indigo-800">CSV</a>}
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>Section</th><th className={`${th} text-right`}>Deductions</th><th className={`${th} text-right`}>Base</th>
                <th className={`${th} text-right`}>TDS</th><th className={`${th} text-right`}>Pending</th><th className={`${th} text-right`}>Deposited</th>
                <th className={`${th} text-right`}>Overdue</th><th className={`${th} text-right`}>Interest (info)</th>
              </tr>
            </thead>
            <tbody>
              {summary.length === 0 && <tr><td className={`${td} text-center text-slate-400`} colSpan={8}>No deductions for these filters.</td></tr>}
              {summary.map((s) => (
                <tr key={s.sectionId} className="border-t border-slate-100">
                  <td className={td}><Link href={`?${new URLSearchParams({ ...Object.fromEntries(qs), section: String(s.sectionId) }).toString()}`} className="font-medium text-indigo-700 hover:underline">{s.sectionCode}</Link> <span className="text-slate-500">{s.sectionName}</span></td>
                  <td className={`${td} text-right tabular-nums`}>{s.count}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(s.baseAmount)}</td>
                  <td className={`${td} text-right font-medium tabular-nums`}>{fmtMoney(s.amount)}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(s.pending)}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(s.deposited)}</td>
                  <td className={`${td} text-right tabular-nums ${s.overdue ? "text-rose-700" : ""}`}>{fmtMoney(s.overdue)}</td>
                  <td className={`${td} text-right tabular-nums`}>{fmtMoney(s.interest)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <TdsDisclaimer className="mt-5" />
    </div>
  );
}
