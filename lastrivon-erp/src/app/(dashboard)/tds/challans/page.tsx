import Link from "next/link";
import { Download, Undo2 } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { quarterLabel, recentFinancialYears } from "@/lib/tds";
import { depositAccounts, listChallans, parseTdsFilters, pendingDeposits, tdsFilterOptions } from "@/server/api/tds";
import { DataTable } from "@/components/DataTable";
import { MiniForm } from "@/components/MiniForm";
import { Card, PageHeader } from "@/components/ui";
import { TdsDisclaimer, TdsTabs } from "@/components/tds/TdsTabs";
import { TdsFilterBar } from "@/components/tds/TdsFilterBar";
import { ChallanForm } from "@/components/tds/ChallanForm";
import { TdsActionButton } from "@/components/tds/TdsActionButton";

export const dynamic = "force-dynamic";

export default async function TdsChallansPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("tds");
  const canWrite = can(user.role, "tds", "write");
  const sp = await searchParams;
  const now = new Date();
  const f = parseTdsFilters(sp, now);
  const [pending, challans, accounts, options] = await Promise.all([
    pendingDeposits(now),
    listChallans({ fy: f.fy, quarter: f.quarter, sectionId: f.sectionId }),
    depositAccounts(),
    tdsFilterOptions(),
  ]);
  const years = [...new Set([f.fy, ...recentFinancialYears(now, 3)])].sort().reverse();
  const overdue = pending.filter((p) => p.overdue);
  const pendingTotal = pending.reduce((s, p) => s + p.amount, 0);

  const rows = challans.map((c) => ({
    id: c.id,
    number: c.number,
    depositDate: c.depositDate,
    sectionCode: c.sectionCode ?? "-",
    majorHead: c.majorHead ?? "-",
    period: `${quarterLabel(c.quarter)} · FY ${c.financialYear}`,
    bsrCode: c.bsrCode ?? "-",
    challanSerialNo: c.challanSerialNo ?? "-",
    cin: c.cin ?? "-",
    taxAmount: c.taxAmount,
    interest: c.interest,
    lateFee: c.lateFee,
    totalAmount: c.totalAmount,
    account: c.accountName ? `${c.accountCode} · ${c.accountName}` : c.accountCode,
    deductions: c.deductionCount,
    actions: canWrite ? (
      <span className="flex justify-end gap-1">
        <MiniForm
          label="Edit" size="sm" variant="secondary" method="PUT" title={`Challan ${c.number}`} submitLabel="Save"
          endpoint={`/api/tds/challans/${c.id}`}
          fields={[
            { key: "bsrCode", label: "BSR code (7 digits)", type: "text", required: true, defaultValue: c.bsrCode ?? "" },
            { key: "challanSerialNo", label: "Challan serial no. (5 digits)", type: "text", required: true, defaultValue: c.challanSerialNo ?? "" },
            { key: "notes", label: "Notes", type: "text", defaultValue: c.notes ?? "" },
          ]}
        />
        <TdsActionButton
          label="Reverse"
          title={`Reverse challan ${c.number}?`}
          endpoint={`/api/tds/challans/${c.id}/reverse`}
          variant="danger"
          icon={<Undo2 className="h-3.5 w-3.5" aria-hidden="true" />}
          reasonLabel="Reason (e.g. entered twice)"
          confirmLabel="Reverse challan"
          message={<>Use this only for a challan recorded by mistake. A reversal journal ({fmtMoney(c.totalAmount)} back to {c.accountName ?? c.accountCode}) is posted today, the challan is removed and its {c.deductionCount} deduction(s) go back to pending deposit.</>}
        />
      </span>
    ) : null,
  }));
  const totals = challans.reduce((s, c) => ({ tax: s.tax + c.taxAmount, other: s.other + c.interest + c.lateFee, total: s.total + c.totalAmount }), { tax: 0, other: 0, total: 0 });
  const qs = new URLSearchParams({ fy: f.fy });
  if (f.quarter) qs.set("quarter", String(f.quarter));

  return (
    <div>
      <PageHeader
        title="TDS challans"
        subtitle="Deposit the tax deducted (ITNS 281, 0020 company / 0021 non-company deductees): due by the 7th of the next month, 30 April for March"
        actions={
          <Link href="/api/tds/export/pending" prefetch={false} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <Download className="h-4 w-4" aria-hidden="true" /> Pending CSV
          </Link>
        }
      />
      <TdsTabs active="challans" />

      <Card
        title={`Pending deposits · ${pending.length} deduction(s) · ${fmtMoney(pendingTotal)}`}
        className="mb-5"
        actions={overdue.length ? <span className="text-xs font-semibold text-rose-700">{overdue.length} overdue · {fmtMoney(overdue.reduce((s, p) => s + p.amount, 0))}</span> : undefined}
      >
        <ChallanForm pending={pending} accounts={accounts} canWrite={canWrite} today={todayISO(now)} />
        <p className="mt-3 text-xs text-slate-500">
          Interest for late deposit is shown for information at 1.5% per month or part of a month from the date of deduction to the date of deposit; enter the amount actually paid on the challan.
        </p>
      </Card>

      <TdsFilterBar
        years={years} fy={f.fy} quarter={f.quarter}
        sections={options.sections.map((s) => ({ value: String(s.id), label: `${s.code} · ${s.name}` }))} sectionId={f.sectionId}
      />
      <DataTable
        rows={rows}
        searchKeys={["number", "bsrCode", "challanSerialNo", "cin", "sectionCode"]}
        exportName={`tds-challans-${f.fy}`}
        emptyText={`No challans in FY ${f.fy}${f.quarter ? ` ${quarterLabel(f.quarter)}` : ""}.`}
        columns={[
          { key: "number", label: "Challan", type: "docnum" },
          { key: "depositDate", label: "Deposited", type: "date" },
          { key: "sectionCode", label: "Section" },
          { key: "majorHead", label: "Major head" },
          { key: "period", label: "Quarter" },
          { key: "bsrCode", label: "BSR" },
          { key: "challanSerialNo", label: "Serial" },
          { key: "cin", label: "CIN" },
          { key: "taxAmount", label: "Tax", type: "money" },
          { key: "interest", label: "Interest", type: "money" },
          { key: "lateFee", label: "Late fee", type: "money" },
          { key: "totalAmount", label: "Total", type: "money" },
          { key: "account", label: "Paid from" },
          { key: "deductions", label: "Deductions", type: "num" },
          ...(canWrite ? [{ key: "actions", label: "" }] : []),
        ]}
      />
      <p className="mt-2 text-right text-xs text-slate-500">
        {challans.length} challan(s) · tax {fmtMoney(totals.tax)} · interest and fees {fmtMoney(totals.other)} · paid <span className="font-semibold text-slate-700">{fmtMoney(totals.total)}</span>
        {challans.length ? ` · last on ${fmtDate(challans[0].depositDate)}` : ""}
      </p>
      <TdsDisclaimer className="mt-5" />
    </div>
  );
}
