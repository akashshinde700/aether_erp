import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { MiniForm } from "@/components/MiniForm";
import { SimpleAttachmentPanel } from "@/components/SimpleAttachmentPanel";
import { EInvoiceButton } from "./EInvoiceButton";
import { fmtMoney, fmtDate, fmtQty } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { DocLink } from "@/components/DocLink";
import { can } from "@/lib/permissions";
import { isManager } from "@/lib/auth";
import { BillToShiftPanel } from "@/components/BillToShiftPanel";
import { findJobworkTransaction } from "@/server/api/jobworkTransactions";
import Link from "next/link";
import { effectiveInvoiceStatus, invoiceCreditBalance, invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";

export const dynamic = "force-dynamic";

export default async function InvoiceDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("invoices");
  const canWrite = can(user.role, "invoices", "write");
  const canPay = can(user.role, "payments", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const inv = await prisma.salesInvoice.findUnique({
    where: { id: recordId },
    include: { party: true, lines: { include: { item: true } }, payments: { orderBy: { date: "asc" } }, salesOrder: true, jobcard: { select: { id: true, number: true, inwardMovementId: true } }, billToShift: true },
  });
  if (!inv) notFound();
  const transaction = inv.transactionId ? await findJobworkTransaction(inv.transactionId) : null;
  const shiftParties = transaction ? await prisma.party.findMany({
    where: { isActive: true, type: { in: ["CUSTOMER", "BOTH"] } },
    orderBy: { name: "asc" }, select: { id: true, name: true, code: true },
  }) : [];
  const attachments = await prisma.attachment.findMany({
    where: { refType: "INVOICE", refId: inv.id },
    orderBy: { createdAt: "desc" },
    select: { id: true, filename: true, mimeType: true, size: true, category: true, refType: true, refId: true, uploadedById: true, createdAt: true },
  });
  const outstanding = invoiceOutstanding(inv);
  const creditBalance = invoiceCreditBalance(inv);
  const status = effectiveInvoiceStatus(inv);

  return (
    <div>
      <PageHeader title={`Invoice ${inv.number}`} subtitle={`Customer: ${inv.party.name}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <LinkButton href={`/invoices/${inv.id}/print`} label="🖨 Print" variant="secondary" />
            {inv.status !== "DRAFT" && inv.status !== "CANCELLED" && <EInvoiceButton invoiceId={inv.id} />}
            {canWrite && inv.status === "DRAFT" && (
              <DocActions actions={[
                { label: "Issue Invoice", endpoint: `/api/invoices/${inv.id}/issue`, variant: "primary",
                  confirm: `Issue ${inv.number}? A sales journal posts to the GL.` },
              ]} />
            )}
            {canPay && OPEN_INVOICE_STATUSES.includes(status) && outstanding > 0.01 && (
              <MiniForm label="Record Payment" title={`Record payment — ${inv.number}`}
                endpoint={`/api/invoices/${inv.id}/payments`}
                fields={[
                  { key: "date", label: "Date", type: "date", required: true },
                  { key: "amount", label: `Amount (balance ${fmtMoney(outstanding)})`, type: "number", required: true, defaultValue: outstanding },
                  { key: "mode", label: "Mode", type: "select", opts: [
                    { value: "BANK", label: "Bank transfer" }, { value: "UPI", label: "UPI" },
                    { value: "CASH", label: "Cash" }, { value: "CHEQUE", label: "Cheque" }] },
                  { key: "reference", label: "Reference", type: "text" },
                ]} />
            )}
            <DocActions actions={[]} backHref="/invoices" />
          </div>
        } />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <DetailGrid items={[
            { label: "Status", value: <Badge status={status} /> },
            { label: "Invoice date", value: fmtDate(inv.date) },
            { label: "Due date", value: fmtDate(inv.dueDate) },
            { label: "From SO", value: <DocLink base="/sales-orders" doc={inv.salesOrder} /> },
            { label: "Transaction", value: transaction ? <Link href={`/jobwork-transactions/${transaction.id}`} className="text-indigo-700 hover:underline">{transaction.number}</Link> : "-" },
            { label: "Inward Party", value: transaction?.inwardParty.name ?? "-" },
            { label: "Outward Party", value: transaction?.outwardParty.name ?? "-" },
            { label: "Original Bill To Party", value: transaction?.originalBillToParty.name ?? inv.party.name },
            { label: "Jobcard / Inward", value: inv.jobcard ? <Link href={`/jobcards/${inv.jobcard.id}`} className="text-indigo-700 hover:underline">{inv.jobcard.number} · Inward #{inv.jobcard.inwardMovementId ?? "-"}</Link> : "-" },
            { label: "GSTIN", value: inv.party.gstin ?? "-" },
            { label: "State", value: inv.party.stateCode ? String(inv.party.stateCode).padStart(2, "0") : "-" },
            { label: "Amount paid", value: fmtMoney(Number(inv.amountPaid)) },
            { label: "Processed returns", value: fmtMoney(Number(inv.amountReturned)) },
            { label: "Balance", value: <span className="font-bold text-amber-600">{fmtMoney(outstanding)}</span> },
            ...(creditBalance > 0.01 ? [{ label: "Customer credit / refund pending", value: <span className="font-bold text-emerald-700">{fmtMoney(creditBalance)}</span> }] : []),
          ]} />
          <div className="mt-5">
            <LineTable
              columns={[{ label: "Item" }, { label: "Description" }, { label: "Qty" }, { label: "Rate" }, { label: "GST %" }, { label: "Amount" }]}
              rows={inv.lines.map((l) => ({
                key: l.id,
                cells: [l.itemId ? (l.item?.code ?? `#${l.itemId}`) : "-", l.description, fmtQty(Number(l.qty)), fmtMoney(Number(l.rate)), String(l.gstRate), fmtMoney(Number(l.amount))],
              }))}
            />
            <TotalsBox subtotal={Number(inv.subtotal)} cgst={Number(inv.cgst)} sgst={Number(inv.sgst)} igst={Number(inv.igst)} total={Number(inv.total)} />
          </div>
        </div>

        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Payments</div>
          <div className="divide-y divide-slate-50">
            {inv.payments.length === 0 && <p className="px-4 py-4 text-sm text-slate-400">No payments recorded.</p>}
            {inv.payments.map((p) => (
              <div key={p.id} className="px-4 py-2.5 text-sm">
                <div className="flex justify-between">
                  <span className="text-slate-600">{fmtDate(p.date)} · {p.mode}</span>
                  <span className="font-semibold tabular-nums text-emerald-600">{fmtMoney(Number(p.amount))}</span>
                </div>
                {p.reference && <div className="text-xs text-slate-400">Ref: {p.reference}</div>}
              </div>
            ))}
          </div>
          {inv.notes && <p className="border-t border-slate-100 px-4 py-3 text-xs text-slate-500">{inv.notes}</p>}
        </div>
      </div>

      {transaction && (
        <div className="mt-5">
          <BillToShiftPanel
            transactionId={transaction.id}
            currentBillToParty={transaction.billToParty}
            originalBillToParty={transaction.originalBillToParty}
            parties={shiftParties}
            shifts={transaction.billToShifts}
            canRequest={can(user.role, "jobwork-transactions", "write")}
            canConfirm={isManager(user)}
          />
        </div>
      )}

      <div className="mt-5">
        <SimpleAttachmentPanel
          refType="INVOICE" refId={inv.id} attachments={attachments}
          heading="Customer payment proofs (UPI screenshot / cheque / bank advice)"
          uploadLabel="Upload payment proof"
          emptyText="No payment proof uploaded by the customer for this bill yet — jobcard bill payments land here."
          canUpload={canWrite} />
      </div>
    </div>
  );
}
