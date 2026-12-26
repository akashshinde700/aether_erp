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
import { DocLink, DocLinks } from "@/components/DocLink";
import { can } from "@/lib/permissions";
import { isManager } from "@/lib/auth";
import { BillToShiftPanel } from "@/components/BillToShiftPanel";
import { findJobworkTransaction } from "@/server/api/jobworkTransactions";
import Link from "next/link";
import { effectiveInvoiceStatus, invoiceCreditBalance, invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";
import { EwbPanel } from "@/components/eway/EwbPanel";
import { AuditHistory } from "@/components/AuditHistory";
import { DocStepper } from "../../sales-orders/[id]/_kit/DocStepper";
import { invoiceStepper } from "../../sales-orders/[id]/_kit/steps";
import { loadInvoiceLinks } from "./data";
import { pricingTotals, shipToText } from "@/components/salesDocFields";
import { SUPPLY_TYPE_LABELS, isSupplyType } from "@/lib/salesPricing";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";

export default async function InvoiceDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("invoices");
  const canWrite = can(user.role, "invoices", "write");
  const canPay = can(user.role, "payments", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const inv = await prisma.salesInvoice.findUnique({
    where: { id: recordId },
    include: {
      party: true, lines: { include: { item: true }, orderBy: { id: "asc" } }, payments: { orderBy: { date: "asc" } }, salesOrder: true,
      jobcard: { select: { id: true, number: true, inwardMovementId: true } }, billToShift: true,
      salesperson: { select: { id: true, name: true } },
      shipToAddress: { select: { id: true, label: true, addressLine: true, city: true, pincode: true, stateCode: true, gstin: true } },
    },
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
  const links = await loadInvoiceLinks(inv, user);
  const { flags } = links;
  const tdsAmount = Number(inv.tdsAmount);
  const showChallanColumn = inv.lines.some((l) => l.dispatchLineId);
  const stepper = invoiceStepper({ status, amountPaid: Number(inv.amountPaid) });

  return (
    <div>
      <PageHeader title={`Invoice ${inv.number}`} subtitle={`Customer: ${inv.party.name}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <LinkButton href={`/invoices/${inv.id}/print`} label="🖨 Print" variant="secondary" />
            {inv.status !== "DRAFT" && inv.status !== "CANCELLED" && <EInvoiceButton invoiceId={inv.id} />}
            {flags.createDispatch && (
              <LinkButton href={`/dispatch/new?invoiceId=${inv.id}`} label="Create dispatch" variant="secondary" />
            )}
            {flags.applyAdvance && (
              <LinkButton href={`/advances?tab=customer&partyId=${inv.partyId}`} label="Apply advance" variant="secondary" />
            )}
            {flags.recordTds && (
              <LinkButton href={`/tds/receivable?invoiceId=${inv.id}`} label="Record TDS deducted by customer" variant="secondary" />
            )}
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
          <div className="mb-5"><DocStepper model={stepper} label="Invoice progress" /></div>
          <DetailGrid items={[
            { label: "Status", value: <Badge status={status} /> },
            { label: "Invoice date", value: fmtDate(inv.date) },
            { label: "Due date", value: fmtDate(inv.dueDate) },
            { label: "From SO", value: <DocLink base="/sales-orders" doc={inv.salesOrder} /> },
            { label: "Customer PO", value: inv.customerPoNo ?? "-" },
            { label: "Salesperson", value: inv.salesperson?.name ?? "-" },
            ...(links.billedFrom ? [{
              label: "Billed from dispatch",
              value: <Link href={`/dispatch/${links.billedFrom.id}`} className={linkCls}>{links.billedFrom.number}</Link>,
            }] : []),
            ...(links.dispatches.length ? [{ label: "Dispatch challans", value: <DocLinks base="/dispatch" docs={links.dispatches} /> }] : []),
            ...(links.proformas.length ? [{ label: "From proforma", value: <DocLinks base="/proforma-invoices" docs={links.proformas} /> }] : []),
            ...(links.serviceCall ? [{
              label: "Against service call",
              value: <Link href={`/service-calls/${links.serviceCall.id}`} className={linkCls}>{links.serviceCall.number}</Link>,
            }] : []),
            ...(links.serviceContract ? [{
              label: "Against contract",
              value: <Link href={`/service-calls/contracts/${links.serviceContract.id}`} className={linkCls}>{links.serviceContract.number}</Link>,
            }] : []),
            { label: "Transaction", value: transaction ? <Link href={`/jobwork-transactions/${transaction.id}`} className={linkCls}>{transaction.number}</Link> : "-" },
            { label: "Inward Party", value: transaction?.inwardParty.name ?? "-" },
            { label: "Outward Party", value: transaction?.outwardParty.name ?? "-" },
            { label: "Original Bill To Party", value: transaction?.originalBillToParty.name ?? inv.party.name },
            { label: "Jobcard / Inward", value: inv.jobcard ? <Link href={`/jobcards/${inv.jobcard.id}`} className={linkCls}>{inv.jobcard.number} · Inward #{inv.jobcard.inwardMovementId ?? "-"}</Link> : "-" },
            { label: "GSTIN", value: inv.party.gstin ?? "-" },
            { label: "State", value: inv.party.stateCode ? String(inv.party.stateCode).padStart(2, "0") : "-" },
            // Round 6 · sales pricing: place of supply, supply type (LUT) and the delivery address.
            { label: "Place of supply", value: inv.placeOfSupplyStateCode ? String(inv.placeOfSupplyStateCode).padStart(2, "0") : "-" },
            { label: "Supply type", value: `${isSupplyType(inv.supplyType) ? SUPPLY_TYPE_LABELS[inv.supplyType] : inv.supplyType ?? "-"}${inv.lutNumber ? ` · LUT ${inv.lutNumber}` : ""}` },
            { label: "Ship to", value: shipToText(inv.shipToAddress) },
            { label: "Amount paid", value: fmtMoney(Number(inv.amountPaid)) },
            { label: "Processed returns", value: fmtMoney(Number(inv.amountReturned)) },
            { label: "Balance", value: <span className="font-bold text-amber-600">{fmtMoney(outstanding)}</span> },
            ...(creditBalance > 0.01 ? [{ label: "Customer credit / refund pending", value: <span className="font-bold text-emerald-700">{fmtMoney(creditBalance)}</span> }] : []),
          ]} />
          <div className="mt-5">
            <LineTable
              columns={[
                { label: "Item" }, { label: "Description" }, ...(showChallanColumn ? [{ label: "Challan" }] : []),
                { label: "HSN" }, { label: "Qty" }, { label: "Rate" }, { label: "Disc %" }, { label: "GST %" }, { label: "Amount" },
              ]}
              rows={inv.lines.map((l) => {
                const challan = l.dispatchLineId ? links.challanByLine.get(l.dispatchLineId) : undefined;
                return {
                  key: l.id,
                  cells: [
                    l.itemId ? (l.item?.code ?? `#${l.itemId}`) : "-", l.description,
                    ...(showChallanColumn ? [challan ? <Link key="dc" href={`/dispatch/${challan.id}`} className={linkCls}>{challan.number}</Link> : "-"] : []),
                    l.hsnCode || l.item?.hsnCode || "-",
                    `${fmtQty(Number(l.qty))}${l.uom ? ` ${l.uom}` : ""}`, fmtMoney(Number(l.rate)), Number(l.discountPct) ? String(Number(l.discountPct)) : "-", String(l.gstRate), fmtMoney(Number(l.amount)),
                  ],
                };
              })}
            />
            {(() => {
              const pt = pricingTotals(inv, inv.lines);
              return <TotalsBox subtotal={pt.subtotal} cgst={Number(inv.cgst)} sgst={Number(inv.sgst)} igst={Number(inv.igst)} total={Number(inv.total)} extra={pt.extra.length ? pt.extra : undefined} />;
            })()}
            {tdsAmount > 0.005 && (
              <div className="ml-auto mt-1 flex w-full max-w-xs justify-between text-sm text-slate-600" data-testid="invoice-tds">
                <span>TDS deducted by customer</span><span className="tabular-nums">{fmtMoney(tdsAmount)}</span>
              </div>
            )}
          </div>
        </div>

        <div className="space-y-4">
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
            {inv.terms && <p className="whitespace-pre-line border-t border-slate-100 px-4 py-3 text-xs text-slate-500"><span className="font-semibold text-slate-600">Terms: </span>{inv.terms}</p>}
          </div>

          {links.canSeeAdvances && (links.adjustments.length > 0 || flags.applyAdvance) && (
            <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" data-testid="invoice-advances">
              <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                <span className="text-sm font-semibold text-slate-800">Advances adjusted</span>
                {flags.applyAdvance && (
                  <Link href={`/advances?tab=customer&partyId=${inv.partyId}`} className="text-xs font-medium text-indigo-700 hover:underline">Apply advance</Link>
                )}
              </div>
              {links.adjustments.length === 0 ? (
                <p className="px-4 py-4 text-sm text-slate-400">No advance adjusted against this invoice. The customer has an open advance that can be applied.</p>
              ) : (
                <div className="divide-y divide-slate-50">
                  {links.adjustments.map((a) => (
                    <div key={a.id} className="flex justify-between px-4 py-2.5 text-sm">
                      <span className="text-slate-600">
                        <Link href={`/advances/${a.advanceId}`} className={linkCls}>{a.advanceNumber}</Link> · {fmtDate(a.date)}
                      </span>
                      <span className="font-semibold tabular-nums text-emerald-600">{fmtMoney(a.amount)}</span>
                    </div>
                  ))}
                  <div className="flex justify-between px-4 py-2.5 text-sm font-semibold text-slate-700">
                    <span>Total adjusted</span><span className="tabular-nums">{fmtMoney(links.adjustedTotal)}</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="mt-5">
        <EwbPanel refType="INVOICE" refId={inv.id} user={user} />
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

      <div className="mt-5">
        <AuditHistory entity="SalesInvoice" id={inv.id} />
      </div>
    </div>
  );
}
