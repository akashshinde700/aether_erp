import Link from "next/link";
import { BadgeIndianRupee, CircleCheck, Clock, Download, Scale, Undo2 } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtMoney, todayISO } from "@/lib/format";
import { quarterLabel, recentFinancialYears } from "@/lib/tds";
import { glCheck, listReceivables, parseTdsFilters, receivableInvoiceOptions, tdsFilterOptions } from "@/server/api/tds";
import { DataTable } from "@/components/DataTable";
import { MiniForm } from "@/components/MiniForm";
import { Card, PageHeader } from "@/components/ui";
import { KpiCard, KpiGrid } from "@/components/dash";
import { TdsDisclaimer, TdsTabs } from "@/components/tds/TdsTabs";
import { TdsFilterBar } from "@/components/tds/TdsFilterBar";
import { TdsActionButton } from "@/components/tds/TdsActionButton";
import { ReceivableForm } from "@/components/tds/ReceivableForm";

export const dynamic = "force-dynamic";

const STATUS_OPTIONS = [
  { value: "", label: "All" },
  { value: "PENDING", label: "Form 16A pending" },
  { value: "RECEIVED", label: "Form 16A received" },
];

export default async function TdsReceivablePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("tds");
  const canWrite = can(user.role, "tds", "write");
  const sp = await searchParams;
  const now = new Date();
  const f = parseTdsFilters(sp, now);
  const statusRaw = typeof sp.status === "string" ? sp.status.toUpperCase() : "";
  const status = statusRaw === "PENDING" || statusRaw === "RECEIVED" ? statusRaw : null;
  const invoiceId = posInt(typeof sp.invoiceId === "string" ? sp.invoiceId : null);
  const [rows, gl, options, invoices, sections] = await Promise.all([
    listReceivables({ fy: f.fy, quarter: f.quarter, partyId: f.partyId, status }),
    glCheck(),
    tdsFilterOptions(),
    canWrite ? receivableInvoiceOptions() : Promise.resolve([]),
    // Every section: a customer may deduct under a section we do not deduct under ourselves (inactive here).
    prisma.tdsSection.findMany({ orderBy: { code: "asc" }, select: { code: true, name: true, rateOthers: true, isActive: true } }),
  ]);
  const years = [...new Set([f.fy, ...recentFinancialYears(now, 3)])].sort().reverse();
  const pending = rows.filter((r) => r.certificateStatus === "PENDING");
  const received = rows.filter((r) => r.certificateStatus === "RECEIVED");
  const sum = (list: typeof rows) => list.reduce((s, r) => s + r.amount, 0);
  const qs = new URLSearchParams({ fy: f.fy });
  if (f.quarter) qs.set("quarter", String(f.quarter));
  if (status) qs.set("status", status);

  const data = rows.map((r) => ({
    id: r.id,
    date: r.date,
    partyName: r.partyName,
    invoice: r.invoiceId ? <Link href={`/invoices/${r.invoiceId}`} className="font-medium text-indigo-700 hover:underline">{r.invoiceNo}</Link> : "-",
    invoiceNo: r.invoiceNo ?? "-",
    sectionCode: r.sectionCode,
    amount: r.amount,
    period: r.quarter ? `${quarterLabel(r.quarter)} · FY ${r.financialYear}` : r.financialYear ?? "-",
    certificateStatus: r.certificateStatus,
    certificateNo: r.certificateNo ?? "-",
    certificateDate: r.certificateDate,
    paymentNo: r.paymentNo ?? "-",
    actions: canWrite ? (
      <span className="flex justify-end gap-1">
        <MiniForm
          label="Form 16A" size="sm" variant="secondary" method="PUT" title={`Form 16A · ${r.partyName} · ${r.invoiceNo ?? ""}`} submitLabel="Save"
          endpoint={`/api/tds/receivables/${r.id}`}
          fields={[
            { key: "certificateStatus", label: "Status", type: "select", defaultValue: r.certificateStatus === "PENDING" ? "RECEIVED" : r.certificateStatus, opts: [{ value: "RECEIVED", label: "Received" }, { value: "PENDING", label: "Pending" }] },
            { key: "certificateNo", label: "Certificate number", type: "text", defaultValue: r.certificateNo ?? "" },
            { key: "certificateDate", label: "Certificate date", type: "date", defaultValue: r.certificateDate ?? todayISO(now) },
          ]}
        />
        {r.certificateStatus === "PENDING" && r.invoiceId && (
          <TdsActionButton
            label="Reverse"
            title="Reverse this TDS entry?"
            endpoint={`/api/tds/receivables/${r.id}/cancel`}
            variant="danger"
            icon={<Undo2 className="h-3.5 w-3.5" aria-hidden="true" />}
            reasonLabel="Reason"
            confirmLabel="Reverse entry"
            message={<>A reversal journal (Dr Sundry Debtors / Cr TDS Receivable {fmtMoney(r.amount)}) is posted today and the TDS settlement is removed from invoice {r.invoiceNo}, so its outstanding goes up by {fmtMoney(r.amount)}.</>}
          />
        )}
      </span>
    ) : null,
  }));

  return (
    <div>
      <PageHeader
        title="TDS receivable"
        subtitle="TDS deducted by customers on our invoices: settles the invoice like a receipt and waits for the Form 16A"
        actions={
          <a href={`/api/tds/export/receivables?${qs.toString()}`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
            <Download className="h-4 w-4" aria-hidden="true" /> CSV
          </a>
        }
      />
      <TdsTabs active="receivable" />

      <KpiGrid cols={4} className="mb-5">
        <KpiCard label={`Deducted by customers · FY ${f.fy}`} value={fmtMoney(sum(rows))} sub={`${rows.length} entr${rows.length === 1 ? "y" : "ies"}`} icon={<BadgeIndianRupee className="h-4 w-4" />} tone="violet" />
        <KpiCard label="Form 16A pending" value={fmtMoney(sum(pending))} sub={`${pending.length} certificate(s) to collect`} icon={<Clock className="h-4 w-4" />} tone={pending.length ? "amber" : "green"} />
        <KpiCard label="Form 16A received" value={fmtMoney(sum(received))} sub={`${received.length} certificate(s)`} icon={<CircleCheck className="h-4 w-4" />} tone="green" />
        <KpiCard label="TDS Receivable ledger (1310)" value={fmtMoney(gl.receivable.ledger)} sub={gl.receivable.difference ? `Differs from entries by ${fmtMoney(gl.receivable.difference)}` : "Matches the entries"} icon={<Scale className="h-4 w-4" />} tone={gl.receivable.difference ? "amber" : "teal"} />
      </KpiGrid>

      {canWrite && (
        <Card title="Record TDS deducted by a customer" className="mb-5">
          <ReceivableForm
            invoices={invoices}
            sections={sections.map((s) => ({ code: s.code, name: s.isActive ? s.name : `${s.name} (inactive for our deductions)`, rate: Number(s.rateOthers) }))}
            today={todayISO(now)}
            defaultInvoiceId={invoiceId}
          />
        </Card>
      )}

      <TdsFilterBar
        years={years} fy={f.fy} quarter={f.quarter}
        parties={options.parties.map((p) => ({ value: String(p.id), label: `${p.name} (${p.code})` }))} partyId={f.partyId}
        statuses={STATUS_OPTIONS} status={status}
      />
      <DataTable
        rows={data}
        searchKeys={["partyName", "invoiceNo", "sectionCode", "certificateNo", "paymentNo"]}
        exportName={`tds-receivable-${f.fy}`}
        emptyText={`No TDS deducted by customers in FY ${f.fy} for these filters.`}
        columns={[
          { key: "date", label: "Date", type: "date" },
          { key: "partyName", label: "Customer", type: "strong" },
          { key: "invoice", label: "Invoice", exportKey: "invoiceNo" },
          { key: "sectionCode", label: "Section" },
          { key: "amount", label: "TDS", type: "money" },
          { key: "period", label: "Quarter" },
          { key: "certificateStatus", label: "Form 16A", type: "status" },
          { key: "certificateNo", label: "Certificate no." },
          { key: "certificateDate", label: "Certificate date", type: "date" },
          { key: "paymentNo", label: "Settlement" },
          ...(canWrite ? [{ key: "actions", label: "" }] : []),
        ]}
      />
      <p className="mt-2 text-right text-xs text-slate-500">
        Total {fmtMoney(sum(rows))} · pending {fmtMoney(sum(pending))} · received {fmtMoney(sum(received))}. Match these with Form 26AS / AIS before claiming the credit.
      </p>
      <TdsDisclaimer className="mt-5" />
    </div>
  );
}
