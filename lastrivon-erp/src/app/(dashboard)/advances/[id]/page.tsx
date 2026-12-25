import Link from "next/link";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { fmtDate, fmtDateTime, fmtMoney, todayISO } from "@/lib/format";
import { ACTIONABLE_ADVANCE_STATUSES, ADVANCE_STATUS_LABELS, DIRECTION_META, modeLabel } from "@/lib/advances";
import { Badge, LinkButton, PageHeader } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { Note } from "@/components/advances/Modal";
import { StatusSteps } from "@/components/advances/StatusSteps";
import { AdvanceActions, ReverseAdjustmentButton } from "@/components/advances/AdvanceActions";
import { DeductTdsButton, type TdsSectionOption } from "@/components/advances/DeductTdsDialog";
import { TdsActionButton } from "@/components/tds/TdsActionButton";
import { loadAdvance } from "@/server/api/advances";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";
const ACCOUNT_LABEL: Record<string, string> = { "1005": "Cash in Hand (1005)", "1200": "Bank (1200)" };
const HISTORY_LABEL: Record<string, string> = {
  CREATE: "Recorded",
  ADJUST: "Adjusted",
  REVERSE_ADJUSTMENT: "Adjustment reversed",
  REFUND: "Refund recorded",
  CANCEL: "Cancelled",
  UPDATE: "Edited",
  TDS: "TDS deducted",
  TDS_REVERSE: "TDS deduction reversed",
};

export default async function AdvanceDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("advances");
  const { id } = await params;
  const advanceId = posInt(id);
  if (!advanceId) notFound();
  const a = await loadAdvance(advanceId);
  if (!a) notFound();

  const meta = DIRECTION_META[a.direction];
  const canWrite = can(user.role, "advances", "write");
  const canParties = can(user.role, "parties");
  const actionable = ACTIONABLE_ADVANCE_STATUSES.includes(a.status) && a.balance > 0;
  const activeAdjustments = a.adjustments.filter((x) => !x.reversedAt);
  const liveTds = a.tds.filter((t) => t.status !== "CANCELLED");
  const canTds = can(user.role, "tds", "write");
  const canDeductTds = canTds && a.direction === "PAID" && a.status !== "CANCELLED" && liveTds.length === 0;
  const sections: TdsSectionOption[] = canDeductTds
    ? (await prisma.tdsSection.findMany({ where: { isActive: true }, orderBy: { code: "asc" } })).map((s) => ({
      id: s.id, code: s.code, name: s.name, rateIndividual: Number(s.rateIndividual), rateOthers: Number(s.rateOthers), rateNoPan: Number(s.rateNoPan),
      thresholdSingle: s.thresholdSingle === null ? null : Number(s.thresholdSingle), thresholdAnnual: s.thresholdAnnual === null ? null : Number(s.thresholdAnnual),
    }))
    : [];
  const allowed = {
    adjust: canWrite && actionable,
    refund: canWrite && actionable && a.refundable > 0,
    edit: canWrite && a.status !== "CANCELLED",
    cancel: canWrite && a.status !== "CANCELLED" && activeAdjustments.length === 0 && a.adjustedAmount === 0
      && a.refunds.length === 0 && a.tdsAmount === 0 && liveTds.length === 0,
  };
  const blockedCancel = canWrite && a.status !== "CANCELLED" && !allowed.cancel
    ? activeAdjustments.length ? `Cancel is not available: reverse the ${activeAdjustments.length} adjustment${activeAdjustments.length === 1 ? "" : "s"} first.`
      : a.refunds.length ? "Cancel is not available: a refund has been recorded."
        : liveTds.length || a.tdsAmount > 0 ? "Cancel is not available: cancel the TDS deduction first." : ""
    : "";
  const blockedRefund = canWrite && actionable && !allowed.refund && a.tdsAmount > 0
    ? `Refund is not available: the open ${fmtMoney(a.balance)} is the TDS part — reverse the TDS deduction to free it.`
    : "";

  const against = [
    a.salesOrder && <Link key="so" href={`/sales-orders/${a.salesOrder.id}`} className={linkCls}>{a.salesOrder.number}</Link>,
    a.proformaInvoice && <Link key="pi" href={`/proforma-invoices/${a.proformaInvoice.id}`} className={linkCls}>{a.proformaInvoice.number}</Link>,
    a.purchaseOrder && <Link key="po" href={`/purchase-orders/${a.purchaseOrder.id}`} className={linkCls}>{a.purchaseOrder.number}</Link>,
  ].filter(Boolean);

  const tiles = [
    { label: a.tdsAmount > 0 ? "Gross amount" : "Amount", value: a.amount, tone: "text-slate-900" },
    { label: "Adjusted", value: a.adjustedAmount, tone: "text-emerald-700" },
    { label: "Refunded", value: a.refundedAmount, tone: "text-violet-700" },
    { label: "Unadjusted balance", value: a.balance, tone: a.balance > 0 ? "text-indigo-700" : "text-slate-500" },
    ...(a.tdsAmount > 0 ? [{ label: "TDS deducted", value: a.tdsAmount, tone: "text-amber-700" }, { label: "Cash part", value: a.cashAmount, tone: "text-slate-700" }] : []),
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title={`${meta.title} ${a.number}`}
        subtitle={`${fmtMoney(a.amount)} ${meta.verb} ${a.party.name} on ${fmtDate(a.date)}`}
        actions={(
          <>
            <Badge status={a.status} label={ADVANCE_STATUS_LABELS[a.status]} />
            <LinkButton href={`/advances/${a.id}/print`} label="Print" variant="secondary" />
            <LinkButton href={`/advances?tab=${a.direction === "RECEIVED" ? "customer" : "supplier"}`} label="All advances" variant="secondary" />
          </>
        )}
      />

      <div className="space-y-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <StatusSteps status={a.status} adjusted={a.adjustedAmount} cancelledLabel={a.status === "CANCELLED" ? `Cancelled on ${fmtDate(a.cancelledAt)}${a.cancelReason ? ` — ${a.cancelReason}` : ""}. The receipt journal was reversed.` : undefined} />
          <div className="flex flex-wrap items-center gap-2">
          <AdvanceActions
            today={todayISO()}
            allowed={allowed}
            advance={{
              id: a.id, number: a.number, direction: a.direction, balance: a.balance, date: a.date, partyId: a.party.id, party: a.party.name,
              tdsAmount: a.tdsAmount, refundable: a.refundable, amount: a.amount, mode: a.mode, reference: a.reference ?? "", notes: a.notes ?? "",
              salesOrder: a.salesOrder ? { id: a.salesOrder.id, number: a.salesOrder.number } : null,
              proformaInvoice: a.proformaInvoice ? { id: a.proformaInvoice.id, number: a.proformaInvoice.number } : null,
              purchaseOrder: a.purchaseOrder ? { id: a.purchaseOrder.id, number: a.purchaseOrder.number } : null,
              paymentNumber: a.payment?.number ?? null, journalNumber: a.journalEntry?.number ?? null,
            }}
          />
          {canDeductTds && (
            <DeductTdsButton
              today={todayISO()}
              sections={sections}
              advance={{
                id: a.id, number: a.number, date: a.date, party: a.party.name, cash: a.cashAmount,
                panNo: a.party.panNo, gstin: a.party.gstin, tdsApplicable: a.party.tdsApplicable, tdsSection: a.party.tdsSection,
              }}
            />
          )}
          </div>
        </div>
        {blockedCancel && <p className="text-xs text-slate-500">{blockedCancel}</p>}
        {blockedRefund && <p className="text-xs text-slate-500">{blockedRefund}</p>}
        {a.status === "ADJUSTED" && <p className="text-xs text-slate-500">Fully adjusted — reverse an adjustment below to free part of the advance again.</p>}
      </div>

      <div className={`grid grid-cols-2 gap-3 ${tiles.length > 4 ? "lg:grid-cols-6" : "lg:grid-cols-4"}`}>
        {tiles.map((t) => (
          <div key={t.label} className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{t.label}</div>
            <div className={`mt-1 text-lg font-bold tabular-nums ${t.tone}`}>{fmtMoney(t.value)}</div>
          </div>
        ))}
      </div>

      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">Details</h2>
        <DetailGrid items={[
          {
            label: meta.partyLabel,
            value: canParties
              ? <Link href={`/parties/${a.party.id}`} className={linkCls}>{a.party.name}</Link>
              : a.party.name,
          },
          { label: "Party code", value: a.party.code },
          { label: "Date", value: fmtDate(a.date) },
          { label: "Mode", value: modeLabel(a.mode) },
          { label: a.mode === "CHEQUE" ? "Cheque no." : "Reference", value: a.reference || "-" },
          { label: "Cash / bank ledger", value: ACCOUNT_LABEL[a.accountCode] ?? a.accountCode },
          { label: "Advance ledger", value: meta.ledger },
          { label: "Against", value: against.length ? <span className="flex flex-wrap gap-2">{against}</span> : "General (not linked)" },
          {
            label: a.direction === "RECEIVED" ? "Receipt document" : "Payment document",
            value: a.payment ? <Link href={`/payments?q=${encodeURIComponent(a.payment.number)}`} className={linkCls}>{a.payment.number}</Link> : a.status === "CANCELLED" ? "Removed on cancel" : "-",
          },
          { label: "Journal", value: a.journalEntry ? <Link href={`/journals/${a.journalEntry.id}`} className={linkCls}>{a.journalEntry.number}</Link> : "-" },
          { label: "PAN", value: a.party.panNo || "-" },
          { label: "Recorded", value: fmtDateTime(a.createdAt) },
          ...(a.status === "CANCELLED" ? [{ label: "Cancelled", value: `${fmtDate(a.cancelledAt)}${a.cancelReason ? ` — ${a.cancelReason}` : ""}` }] : []),
        ]} />
        {a.notes && <p className="mt-3 whitespace-pre-line rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">{a.notes}</p>}
        <div className="mt-3 grid gap-2 md:grid-cols-2">
          <Note>
            {a.direction === "RECEIVED"
              ? "No GST on an advance received for goods (Notification 66/2017-Central Tax): GST is charged on the tax invoice the advance is adjusted against."
              : "No input GST on an advance paid: it is claimed on the supplier's tax invoice."}
          </Note>
          <Note>
            {a.direction === "PAID"
              ? "TDS withheld on this advance (e.g. s.194C / 194J) is recorded with “Deduct TDS” and shows below: the advance becomes the gross amount and the payment document keeps the cash part."
              : "Adjusting settles the invoice like a receipt; the receipt document shows on the customer's statement from the advance date."}
          </Note>
        </div>
      </section>

      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">Adjustments against {meta.docPlural}</h2>
        <LineTable
          columns={[{ label: "Date" }, { label: meta.docLabel }, { label: "Amount" }, { label: "Journal" }, { label: "State" }, { label: "" }]}
          rows={a.adjustments.map((x) => ({
            key: x.id,
            cells: [
              fmtDate(x.date),
              x.document
                ? <Link href={x.document.kind === "invoice" ? `/invoices/${x.document.id}` : `/vendor-bills/${x.document.id}`} className={linkCls}>{x.document.number}</Link>
                : "Deleted document",
              <span key="amt" className={`tabular-nums ${x.reversedAt ? "text-slate-400 line-through" : "font-medium"}`}>{fmtMoney(x.amount)}</span>,
              x.journal ? <Link href={`/journals/${x.journal.id}`} className={linkCls}>{x.journal.number}</Link> : "-",
              x.reversedAt
                ? <span className="text-xs text-slate-500">Reversed {fmtDate(x.reversedAt)}{x.reversalReason ? ` — ${x.reversalReason}` : ""}</span>
                : <Badge status="ACTIVE" label="Active" />,
              !x.reversedAt && canWrite && a.status !== "CANCELLED" && x.document
                ? <ReverseAdjustmentButton advanceId={a.id} adjustmentId={x.id} document={x.document.number} amount={x.amount} />
                : null,
            ],
          }))}
        />
        {a.adjustments.length === 0 && allowed.adjust && (
          <p className="mt-2 text-xs text-slate-500">Not adjusted yet. Use “Adjust against {meta.docPlural}” once the {meta.docLabel} is {a.direction === "RECEIVED" ? "issued" : "posted"}.</p>
        )}
      </section>

      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">{a.direction === "RECEIVED" ? "Refunds paid" : "Refunds received"}</h2>
        <LineTable
          columns={[{ label: "Date" }, { label: "Amount" }, { label: "Mode" }, { label: "Reference" }, { label: "Document" }, { label: "Journal" }]}
          rows={a.refunds.map((r) => ({
            key: r.id,
            cells: [
              fmtDate(r.date),
              <span key="amt" className="font-medium tabular-nums">{fmtMoney(r.amount)}</span>,
              modeLabel(r.mode),
              r.reference || "-",
              r.payment ? <Link href={`/payments?q=${encodeURIComponent(r.payment.number)}`} className={linkCls}>{r.payment.number}</Link> : "-",
              r.journal ? <Link href={`/journals/${r.journal.id}`} className={linkCls}>{r.journal.number}</Link> : "-",
            ],
          }))}
        />
      </section>

      {a.tds.length > 0 && (
        <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">TDS deducted</h2>
          <LineTable
            columns={[{ label: "Deduction" }, { label: "Date" }, { label: "Section" }, { label: "Base" }, { label: "Rate" }, { label: "TDS" }, { label: "Status" }, { label: "" }]}
            rows={a.tds.map((t) => ({
              key: t.id,
              cells: [
                t.number, fmtDate(t.date), t.section, fmtMoney(t.baseAmount), `${t.rate}%`, fmtMoney(t.amount),
                <span key="s" className="flex flex-wrap items-center gap-1"><Badge status={t.status} />{t.challanNo && <span className="text-xs text-slate-500">{t.challanNo}</span>}</span>,
                canTds && t.status === "PENDING_DEPOSIT" && !t.challanNo
                  ? (
                    <TdsActionButton key="rev" label="Reverse" variant="ghost" endpoint={`/api/tds/deductions/${t.id}/cancel`} reasonLabel="Reason"
                      title={`Reverse TDS ${t.number}?`} confirmLabel="Reverse TDS"
                      message={`The advance goes back to its cash part (${fmtMoney(a.cashAmount)}), the TDS settlement document is removed and the 1150 / 2240 journal is reversed today. It needs ${fmtMoney(t.amount)} of the advance still unadjusted.`} />
                  )
                  : null,
              ],
            }))}
          />
        </section>
      )}

      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">Journals</h2>
        {a.journals.length === 0 && <p className="text-sm text-slate-400">No journals.</p>}
        <div className="space-y-3">
          {a.journals.map((j) => (
            <div key={j.id} className="rounded-lg ring-1 ring-slate-200">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-3 py-2 text-xs">
                <span>
                  <Link href={`/journals/${j.id}`} className={`font-semibold ${linkCls}`}>{j.number}</Link>
                  <span className="ml-2 text-slate-500">{fmtDate(j.date)}</span>
                </span>
                <span className="text-slate-600">{j.narration}</span>
              </div>
              <table className="relative w-full text-sm">
                <thead className="sr-only">
                  <tr><th>Account</th><th>Debit</th><th>Credit</th></tr>
                </thead>
                <tbody>
                  {j.lines.map((l) => (
                    <tr key={l.id} className="border-b border-slate-100 last:border-0">
                      <td className="px-3 py-1.5 text-slate-700">{l.code} · {l.account}</td>
                      <td className="w-32 px-3 py-1.5 text-right tabular-nums text-slate-800">{l.debit ? fmtMoney(l.debit) : ""}</td>
                      <td className="w-32 px-3 py-1.5 text-right tabular-nums text-slate-800">{l.credit ? fmtMoney(l.credit) : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">History</h2>
        {a.history.length === 0 ? (
          <p className="text-sm text-slate-400">No history.</p>
        ) : (
          <ol className="space-y-1.5 text-sm">
            {a.history.map((h) => (
              <li key={h.id} className="flex flex-wrap gap-x-2 text-slate-700">
                <span className="font-medium">{HISTORY_LABEL[h.action] ?? h.action}</span>
                <span className="text-slate-500">by {h.user || "system"}</span>
                <span className="text-slate-400">{fmtDateTime(h.at)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
