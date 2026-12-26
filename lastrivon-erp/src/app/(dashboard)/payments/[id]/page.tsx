import Link from "next/link";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtDate, fmtMoney } from "@/lib/format";
import { paymentModeLabel } from "@/lib/banking";
import { Badge, LinkButton, PageHeader } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { AuditHistory } from "@/components/AuditHistory";
import { loadPayment } from "@/server/api/banking";

export const dynamic = "force-dynamic";

/**
 * Round 6 · one receipt / payment: party, mode, bank / cash ledger, cheque, bank charges, the
 * invoices or vendor bills it settles, the excess kept as an advance, its journal and the print
 * (receipt voucher / payment advice).
 */
export default async function PaymentDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("payments");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const p = await loadPayment(recordId);
  if (!p) notFound();

  const receipt = p.direction === "RECEIPT";
  const canInvoices = can(user.role, "invoices");
  const canBills = can(user.role, "vendor-bills");
  const canJournals = can(user.role, "journals");
  const canAdvances = can(user.role, "advances");
  const canParties = can(user.role, "parties");
  const link = (href: string | null, text: string, allowed: boolean) =>
    href && allowed ? <Link href={href} className="text-indigo-700 hover:underline">{text}</Link> : text;
  const charges = p.bankChargesNum;
  const advanceDoc = p.partyAdvance ?? (p.advanceRefund ? { id: p.advanceRefund.advanceId, number: p.advanceRefund.advance.number } : null);

  return (
    <div>
      <PageHeader
        title={`${receipt ? "Receipt" : "Payment"} ${p.number}`}
        subtitle={`${receipt ? "Received from" : "Paid to"} ${p.party?.name ?? "-"} · ${fmtDate(p.date)}`}
        actions={<>
          <LinkButton href={`/payments/${p.id}/print`} label={receipt ? "Print receipt voucher" : "Print payment advice"} variant="secondary" />
          <LinkButton href="/payments" label="All payments" variant="secondary" />
        </>}
      />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Direction", value: <Badge status={p.direction} /> },
          { label: "Party", value: p.party ? link(`/parties/${p.party.id}`, p.party.name, canParties) : "-" },
          { label: "Amount", value: fmtMoney(p.amountNum) },
          { label: "Mode", value: paymentModeLabel(p.mode) },
          { label: receipt ? "Deposited to" : "Paid from", value: p.account ? `${p.account.code} · ${p.account.name}` : p.mode === "CASH" ? "Cash in Hand (default)" : "Bank (default)" },
          ...(p.account?.bankAccountNo ? [{ label: "Bank account", value: `${p.account.bankName ?? ""} ${p.account.bankAccountNo}`.trim() }] : []),
          ...(p.mode === "CHEQUE" ? [{ label: "Cheque", value: `${p.chequeNo ?? "-"}${p.chequeDate ? ` · dated ${fmtDate(p.chequeDate)}` : ""}` }] : []),
          ...(charges > 0 ? [{ label: "Bank charges", value: `${fmtMoney(charges)} (${receipt ? "deducted by the bank" : "paid on top"})` }] : []),
          { label: "Reference", value: p.reference || "-" },
          { label: "Journal", value: p.journal ? link(`/journals/${p.journal.id}`, p.journal.number, canJournals) : "-" },
          ...(advanceDoc ? [{ label: p.advanceRefund ? "Refund of advance" : "Advance", value: link(`/advances/${advanceDoc.id}`, advanceDoc.number, canAdvances) }] : []),
          ...(p.excessAdvance ? [{
            label: "Excess kept as advance",
            value: <>{link(`/advances/${p.excessAdvance.id}`, p.excessAdvance.number, canAdvances)} <span className="text-xs text-slate-500">{fmtMoney(p.excessAdvance.amount)}{p.excessAdvance.payment ? ` · ${p.excessAdvance.payment.number}` : ""}</span></>,
          }] : []),
          ...(p.tdsDeduction ? [{ label: "TDS deduction", value: link(`/tds/${p.tdsDeduction.id}`, p.tdsDeduction.number, can(user.role, "tds")) }] : []),
        ]} />
        {p.notes && <p className="mt-4 whitespace-pre-line text-sm text-slate-600">{p.notes}</p>}
        <div className="mt-5">
          <h2 className="mb-2 text-sm font-semibold text-slate-800">{receipt ? "Invoices settled" : "Bills settled"}</h2>
          {p.documents.length === 0 ? (
            <p className="rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-500 ring-1 ring-slate-200">
              On account: not allocated to {receipt ? "an invoice" : "a bill"}{advanceDoc ? " (an advance document)" : ""}.
            </p>
          ) : (
            <LineTable
              columns={[{ label: receipt ? "Invoice" : "Bill" }, { label: "Date" }, ...(receipt ? [] : [{ label: "Supplier invoice" }, { label: "TDS on bill" }]), { label: "Document total" }, { label: "Settled now" }]}
              rows={p.documents.map((d) => ({
                key: `${d.kind}${d.id}`,
                cells: [
                  link(d.kind === "invoice" ? `/invoices/${d.id}` : `/vendor-bills/${d.id}`, d.number, d.kind === "invoice" ? canInvoices : canBills),
                  fmtDate(d.date),
                  ...(receipt ? [] : [d.supplierInvoiceNo ?? "-", d.tds > 0 ? fmtMoney(d.tds) : "-"]),
                  fmtMoney(d.total),
                  fmtMoney(d.amount),
                ],
              }))}
            />
          )}
        </div>
      </div>
      <AuditHistory entity="Payment" id={p.id} className="mt-4" />
    </div>
  );
}
