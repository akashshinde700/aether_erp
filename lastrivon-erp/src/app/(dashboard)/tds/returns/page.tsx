import { CalendarClock, Download, FileCheck, Landmark, Percent } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney } from "@/lib/format";
import { quarterLabel, quarterOf, recentFinancialYears } from "@/lib/tds";
import { parseTdsFilters, quarterlyReturn } from "@/server/api/tds";
import { DataTable } from "@/components/DataTable";
import { MiniForm } from "@/components/MiniForm";
import { Badge, Card, PageHeader, td, th } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { TdsDisclaimer, TdsNotes, TdsTabs } from "@/components/tds/TdsTabs";
import { TdsFilterBar } from "@/components/tds/TdsFilterBar";

export const dynamic = "force-dynamic";

export default async function TdsReturnsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("tds");
  const canWrite = can(user.role, "tds", "write");
  const sp = await searchParams;
  const now = new Date();
  const f = parseTdsFilters(sp, now);
  const quarter = f.quarter ?? quarterOf(now);
  const ret = await quarterlyReturn(f.fy, quarter, now);
  const years = [...new Set([f.fy, ...recentFinancialYears(now, 3)])].sort().reverse();
  const qs = new URLSearchParams({ fy: f.fy, quarter: String(quarter) });

  const rows = ret.rows.map((r) => ({
    id: r.id,
    serial: r.serial,
    deducteeCode: r.deducteeCode,
    pan: r.pan26q,
    partyName: r.partyName,
    sectionCode: r.sectionCode,
    creditDate: r.creditDate,
    baseAmount: r.baseAmount,
    amount: r.amount,
    date: r.date,
    rate: r.rate,
    remark: r.remark || "-",
    bsrCode: r.bsrCode ?? "-",
    challanDate: r.challanDate,
    challanSerialNo: r.challanSerialNo ?? "-",
    status: r.status,
    certificateNo: r.certificateNo ?? "",
    certificate: canWrite && r.status === "DEPOSITED" ? (
      <span className="flex items-center justify-end gap-2">
        {r.certificateNo && <span className="text-slate-700">{r.certificateNo}</span>}
        <MiniForm
          label={r.certificateNo ? "Edit" : "Add Form 16A no."} size="sm" variant="secondary" method="PUT" title={`Form 16A for ${r.number}`} submitLabel="Save"
          endpoint={`/api/tds/deductions/${r.id}`}
          fields={[{ key: "certificateNo", label: "Form 16A certificate number", type: "text", defaultValue: r.certificateNo ?? "" }]}
        />
      </span>
    ) : (r.certificateNo ?? "-"),
  }));

  return (
    <div>
      <PageHeader
        title="TDS returns (26Q)"
        subtitle="Quarterly statement data for non-salary TDS: deductee rows with their challans, ready to key into the return utility"
        actions={
          <a href={`/api/tds/export/returns?${qs.toString()}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <Download className="h-4 w-4" aria-hidden="true" /> 26Q rows CSV
          </a>
        }
      />
      <TdsTabs active="returns" />
      <TdsFilterBar years={years} fy={f.fy} quarter={quarter} allQuarters={false} />

      <KpiGrid cols={4} className="mb-5">
        <KpiCard label="Return due" value={fmtDate(ret.returnDueDate)} sub={`${quarterLabel(quarter)} · FY ${ret.financialYear}`} icon={<CalendarClock className="h-4 w-4" />} tone={ret.ready ? "green" : "amber"} />
        <KpiCard label="TDS in the quarter" value={fmtMoney(ret.totals.amount)} sub={`${ret.totals.count} deductee row(s) · base ${fmtMoney(ret.totals.baseAmount)}`} icon={<Percent className="h-4 w-4" />} tone="blue" />
        <KpiCard label="Deposited" value={fmtMoney(ret.totals.deposited)} sub={ret.totals.pending ? `${fmtMoney(ret.totals.pending)} still pending` : "Everything deposited"} icon={<Landmark className="h-4 w-4" />} tone={ret.totals.pending ? "red" : "green"} href="/tds/challans" />
        <KpiCard label="Form 16A due" value={fmtDate(ret.form16aDueDate)} sub="Issue to deductees from TRACES" icon={<FileCheck className="h-4 w-4" />} tone="violet" />
      </KpiGrid>

      <div className="mb-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card title="Deductor">
          {ret.deductor ? (
            <dl className="grid grid-cols-[8rem_1fr] gap-y-1 text-sm">
              <dt className="text-slate-500">Name</dt><dd className="font-medium text-slate-800">{ret.deductor.name}</dd>
              <dt className="text-slate-500">TAN</dt><dd className="text-slate-500">Not in the company master</dd>
              <dt className="text-slate-500">PAN</dt><dd>{ret.deductor.pan ?? "-"}</dd>
              <dt className="text-slate-500">GSTIN</dt><dd>{ret.deductor.gstin}</dd>
              <dt className="text-slate-500">Address</dt><dd>{[ret.deductor.addressLine, ret.deductor.city, ret.deductor.pincode].filter(Boolean).join(", ") || "-"}</dd>
              <dt className="text-slate-500">Contact</dt><dd>{[ret.deductor.email, ret.deductor.phone].filter(Boolean).join(" · ") || "-"}</dd>
            </dl>
          ) : <p className="text-sm text-slate-500">Company details are not set up.</p>}
        </Card>
        <Card title={ret.ready ? "Ready to file" : "Before filing"} actions={<Badge status={ret.ready ? "APPROVED" : "PENDING"} label={ret.ready ? "Ready" : "Check"} />}>
          <TdsNotes items={ret.readiness} />
        </Card>
      </div>

      <div className="mb-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card title="Section-wise">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead><tr><th className={th}>Section</th><th className={`${th} text-right`}>Rows</th><th className={`${th} text-right`}>Amount paid / credited</th><th className={`${th} text-right`}>TDS</th><th className={`${th} text-right`}>Deposited</th></tr></thead>
              <tbody>
                {ret.sectionTotals.length === 0 && <tr><td colSpan={5} className={`${td} text-center text-slate-400`}>No deductions.</td></tr>}
                {ret.sectionTotals.map((s) => (
                  <tr key={s.sectionId} className="border-t border-slate-100">
                    <td className={td}><span className="font-medium">{s.sectionCode}</span> <span className="text-slate-500">{s.sectionName}</span></td>
                    <td className={`${td} text-right tabular-nums`}>{s.count}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtMoney(s.baseAmount)}</td>
                    <td className={`${td} text-right font-medium tabular-nums`}>{fmtMoney(s.amount)}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtMoney(s.deposited)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <Card title="Challans of the quarter">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead><tr><th className={th}>Challan</th><th className={th}>Section</th><th className={th}>Head</th><th className={th}>BSR · date · serial</th><th className={`${th} text-right`}>Tax</th><th className={`${th} text-right`}>Interest + fee</th><th className={`${th} text-right`}>Rows</th></tr></thead>
              <tbody>
                {ret.challans.length === 0 && <tr><td colSpan={7} className={`${td} text-center text-slate-400`}>No challans in this quarter.</td></tr>}
                {ret.challans.map((c) => (
                  <tr key={c.id} className="border-t border-slate-100">
                    <td className={td}>{c.number}</td>
                    <td className={td}>{c.sectionCode ?? "-"}</td>
                    <td className={td}>{c.majorHead ?? "-"}</td>
                    <td className={td}>{c.bsrCode ?? "-"} · {fmtDate(c.depositDate)} · {c.challanSerialNo ?? "-"}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtMoney(c.taxAmount)}</td>
                    <td className={`${td} text-right tabular-nums`}>{fmtMoney(c.interest + c.lateFee)}</td>
                    <td className={`${td} text-right tabular-nums`}>{c.deductionCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>

      <h2 className="mb-2 text-sm font-semibold text-slate-800">Deductee rows (annexure)</h2>
      <DataTable
        rows={rows}
        searchKeys={["pan", "partyName", "sectionCode", "bsrCode", "certificateNo"]}
        exportName={`tds-26q-${f.fy}-q${quarter}`}
        pageSize={25}
        emptyText={`No deductions in ${quarterLabel(quarter)} of FY ${f.fy}.`}
        columns={[
          { key: "serial", label: "Sr", type: "num" },
          { key: "deducteeCode", label: "Code" },
          { key: "pan", label: "PAN" },
          { key: "partyName", label: "Deductee", type: "strong" },
          { key: "sectionCode", label: "Section" },
          { key: "creditDate", label: "Paid / credited", type: "date" },
          { key: "baseAmount", label: "Amount", type: "money" },
          { key: "amount", label: "TDS", type: "money" },
          { key: "date", label: "Deducted", type: "date" },
          { key: "rate", label: "Rate", type: "pct" },
          { key: "remark", label: "Remark" },
          { key: "bsrCode", label: "BSR" },
          { key: "challanDate", label: "Challan date", type: "date" },
          { key: "challanSerialNo", label: "Serial" },
          { key: "status", label: "Status", type: "status" },
          { key: "certificate", label: "Form 16A", exportKey: "certificateNo" },
        ]}
      />
      <p className="mt-2 text-xs text-slate-500">
        Deductee code 01 = company, 02 = others; their tax goes on separate challans (major head 0020 company, 0021 others). Remark A = lower deduction under a certificate (s.197), C = higher rate for no or inoperative PAN.
        PANNOTAVBL marks a deductee without a valid PAN.
      </p>
      <TdsDisclaimer className="mt-5" />
    </div>
  );
}
