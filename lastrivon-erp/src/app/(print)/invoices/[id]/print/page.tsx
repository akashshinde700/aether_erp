import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { PrintBar } from "../../../PrintBar";
import { rupeesInWords } from "@/lib/words";
import { requirePageAccess } from "@/lib/scoping";
import { findJobworkTransaction } from "@/server/api/jobworkTransactions";
import { effectiveInvoiceStatus, invoiceCreditBalance, invoiceOutstanding } from "@/lib/invoice";

export const dynamic = "force-dynamic";

export default async function InvoicePrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("invoices");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [inv, company] = await Promise.all([
    prisma.salesInvoice.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        lines: { include: { item: true } },
        salesperson: { select: { name: true } },
        salesOrder: { select: { number: true, customerPoNo: true, customerPoDate: true, salesperson: { select: { name: true } } } },
      },
    }),
    prisma.company.findFirst(),
  ]);
  if (!inv) notFound();
  const transaction = inv.transactionId ? await findJobworkTransaction(inv.transactionId) : null;

  // Customer PO: the invoice's own reference first, else the sales order's (its date only belongs to that PO).
  const so = inv.salesOrder;
  const customerPoNo = inv.customerPoNo?.trim() || so?.customerPoNo?.trim() || null;
  const customerPoDate = so?.customerPoDate && so.customerPoNo?.trim() === customerPoNo ? so.customerPoDate : null;
  const salespersonName = inv.salesperson?.name ?? so?.salesperson?.name ?? null;
  // Bank block (Settings → Bank details): printed only once an account number or a UPI ID is set.
  const bank = company && (company.bankAccountNo || company.upiId) ? company : null;

  const statePair = company && inv.party.stateCode === company.stateCode ? "CGST + SGST" : "IGST";
  const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/invoices/${inv.id}`} />

      {/* company header */}
      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-xs text-[11px] leading-4 text-slate-600">
            {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
            {company?.gstin ? <> · GSTIN: {company.gstin}</> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">TAX INVOICE</div>
          <div className="mt-1 text-[11px] text-slate-600">
            <div><b>Invoice No.:</b> {inv.number}</div>
            <div><b>Date:</b> {fmtDate(inv.date)}</div>
            {inv.dueDate ? <div><b>Due:</b> {fmtDate(inv.dueDate)}</div> : null}
            {customerPoNo ? <div><b>Customer PO:</b> {customerPoNo}{customerPoDate ? ` dt. ${fmtDate(customerPoDate)}` : ""}</div> : null}
            {so ? <div><b>Sales order:</b> {so.number}</div> : null}
            {salespersonName ? <div><b>Salesperson:</b> {salespersonName}</div> : null}
          </div>
        </div>
      </div>

      {/* bill to / ship to */}
      <div className="mt-4 grid grid-cols-2 gap-4">
        <div className="rounded border border-slate-200 p-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Bill To</div>
          <div className="mt-1 text-sm font-semibold text-slate-900">{inv.party.name}</div>
          <div className="text-[11px] leading-4 text-slate-600">
            {inv.party.addressLine}{inv.party.city ? `, ${inv.party.city}` : ""} {inv.party.pincode ?? ""}
            {inv.party.gstin ? <> · GSTIN: {inv.party.gstin}</> : null}
            {inv.party.stateCode ? <> · State: {inv.party.stateCode}</> : null}
          </div>
        </div>
        <div className="rounded border border-slate-200 p-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Place of Supply / Tax Mode</div>
          <div className="mt-1 text-sm text-slate-800">State code {inv.party.stateCode ?? "-"} · {statePair}</div>
          <div className="text-[11px] text-slate-600">Status: {effectiveInvoiceStatus(inv)}</div>
        </div>
      </div>

      {transaction && (
        <div className="mt-3 rounded border border-slate-200 p-3 text-[11px] leading-5 text-slate-600">
          <div className="font-bold uppercase tracking-wider text-slate-500">Linked Jobwork Transaction</div>
          <div><b>Transaction:</b> {transaction.number} · <b>Inward Party:</b> {transaction.inwardParty.name} · <b>Outward Party:</b> {transaction.outwardParty.name}</div>
          <div><b>Original Bill To:</b> {transaction.originalBillToParty.name} · <b>Invoice Bill To (historical):</b> {inv.party.name}</div>
          <div><b>Jobcard:</b> {transaction.jobcards.find((card) => card.id === inv.jobcardId)?.number ?? "-"} · <b>Inward ID:</b> {transaction.jobcards.find((card) => card.id === inv.jobcardId)?.inwardMovementId ?? "-"} · <b>Dispatch:</b> {transaction.dispatches.map((dispatch) => dispatch.number).join(", ") || "-"}</div>
        </div>
      )}

      {/* lines */}
      <table className="mt-5 w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">#</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">Description</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">HSN</th>
            <th className="border border-slate-300 px-2 py-1.5 text-right font-semibold">Qty</th>
            <th className="border border-slate-300 px-2 py-1.5 text-right font-semibold">Rate</th>
            <th className="border border-slate-300 px-2 py-1.5 text-right font-semibold">Amount</th>
          </tr>
        </thead>
        <tbody>
          {inv.lines.map((l, i) => (
            <tr key={l.id}>
              <td className="border border-slate-300 px-2 py-1.5">{i + 1}</td>
              <td className="border border-slate-300 px-2 py-1.5">{l.description || l.item?.name || "-"}</td>
              <td className="border border-slate-300 px-2 py-1.5">{l.item?.hsnCode ?? "-"}</td>
              <td className="border border-slate-300 px-2 py-1.5 text-right tabular-nums">{money(l.qty)}</td>
              <td className="border border-slate-300 px-2 py-1.5 text-right tabular-nums">{money(l.rate)}</td>
              <td className="border border-slate-300 px-2 py-1.5 text-right tabular-nums">{money(l.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* totals */}
      <div className="mt-4 flex justify-between gap-6">
        <div className="w-1/2 text-[11px] text-slate-700">
          <div className="rounded border border-slate-300 p-2">
            <div className="font-semibold">Amount in words</div>
            <div className="mt-0.5 italic">{rupeesInWords(Number(inv.total))}</div>
          </div>
          <div className="mt-3 text-[10px] leading-4 text-slate-500">
            Declaration: We declare that this invoice shows the actual price of the goods/services described and that all
            particulars are true and correct.
          </div>
        </div>
        <div className="w-64 text-[12px]">
          <div className="flex justify-between border-b border-slate-200 py-1"><span>Subtotal</span><span className="tabular-nums">₹{money(inv.subtotal)}</span></div>
          {Number(inv.discount) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>Discount</span><span className="tabular-nums">-₹{money(inv.discount)}</span></div>}
          {Number(inv.cgst) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>CGST</span><span className="tabular-nums">₹{money(inv.cgst)}</span></div>}
          {Number(inv.sgst) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>SGST</span><span className="tabular-nums">₹{money(inv.sgst)}</span></div>}
          {Number(inv.igst) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>IGST</span><span className="tabular-nums">₹{money(inv.igst)}</span></div>}
          {Number(inv.roundOff) !== 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>Round off</span><span className="tabular-nums">{Number(inv.roundOff) > 0 ? "" : "-"}₹{money(Math.abs(Number(inv.roundOff)))}</span></div>}
          <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>Total</span><span className="tabular-nums">₹{money(inv.total)}</span></div>
          {(Number(inv.amountPaid) > 0 || Number(inv.amountReturned) > 0) && (
            <>
              {Number(inv.amountPaid) > 0 && <div className="flex justify-between py-1"><span>Paid</span><span className="tabular-nums">₹{money(inv.amountPaid)}</span></div>}
              {Number(inv.amountReturned) > 0 && <div className="flex justify-between py-1"><span>Processed returns</span><span className="tabular-nums">-₹{money(inv.amountReturned)}</span></div>}
              <div className="flex justify-between py-1 font-semibold"><span>Balance due</span><span className="tabular-nums">₹{money(invoiceOutstanding(inv))}</span></div>
              {invoiceCreditBalance(inv) > 0.01 && <div className="flex justify-between py-1 font-semibold"><span>Customer credit / refund pending</span><span className="tabular-nums">₹{money(invoiceCreditBalance(inv))}</span></div>}
            </>
          )}
        </div>
      </div>

      <div className="mt-16 flex justify-between text-[11px]">
        {bank ? (
          <div className="max-w-xs rounded border border-slate-300 p-2 leading-4 text-slate-700" data-testid="invoice-bank-block">
            <div className="font-semibold text-slate-900">Bank details for payment</div>
            <div>Account name: {bank.name}</div>
            {bank.bankName ? <div>Bank: {bank.bankName}{bank.bankBranch ? `, ${bank.bankBranch}` : ""}</div> : null}
            {bank.bankAccountNo ? <div>A/c no.: <span className="tabular-nums">{bank.bankAccountNo}</span></div> : null}
            {bank.bankIfsc ? <div>IFSC: {bank.bankIfsc}</div> : null}
            {bank.upiId ? <div>UPI: {bank.upiId}</div> : null}
            <div className="mt-1 text-[10px] text-slate-500">Please quote invoice no. {inv.number} with the payment · subject to realization</div>
          </div>
        ) : (
          <div className="text-slate-500">Bank transfer / cheque payable to {company?.name ?? "the company"}<br />UPI accepted · subject to realization</div>
        )}
        <div className="text-center">
          <div className="mb-10">For <b>{company?.name ?? "the company"}</b></div>
          <div className="border-t border-slate-400 pt-1">Authorised signatory</div>
        </div>
      </div>

      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
