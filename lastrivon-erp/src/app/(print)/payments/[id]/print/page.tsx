import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { fmtDate } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { rupeesInWords } from "@/lib/words";
import { paymentModeLabel } from "@/lib/banking";
import { PrintBar } from "../../../PrintBar";
import { loadPayment } from "@/server/api/banking";

export const dynamic = "force-dynamic";

/**
 * Round 6 · receipt voucher (customer receipt) or payment advice (supplier payment): party, mode,
 * bank / cash ledger, cheque number and date, the invoices / bills it settles, TDS deducted on those
 * bills, bank charges, any excess kept as an advance, the amount in words and the signature blocks.
 */
export default async function PaymentPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("payments");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [p, company] = await Promise.all([
    loadPayment(recordId),
    prisma.company.findFirst({ orderBy: { id: "asc" }, select: { name: true, addressLine: true, city: true, pincode: true, gstin: true, phone: true } }),
  ]);
  if (!p) notFound();

  const receipt = p.direction === "RECEIPT";
  const title = p.partyAdvance ? (receipt ? "ADVANCE RECEIPT" : "ADVANCE PAYMENT VOUCHER") : receipt ? "RECEIPT VOUCHER" : "PAYMENT ADVICE";
  const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const box = "rounded border border-slate-300 p-3";
  const label = "text-[10px] font-bold uppercase tracking-wider text-slate-500";
  const partyAddress = p.party ? [p.party.addressLine, p.party.city, p.party.pincode].filter(Boolean).join(", ") : "";
  const charges = p.bankChargesNum;
  const excess = p.excessAdvance?.amount ?? 0;
  const total = Math.round((p.amountNum + excess) * 100) / 100;
  const ledgerMoved = receipt ? total - charges : total + charges;
  const billTds = p.documents.filter((d) => d.kind === "bill" && d.tds > 0);

  return (
    <div className="bg-white p-8 text-slate-800 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/payments/${p.id}`} />

      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-xs text-[11px] leading-4 text-slate-600">
            {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
            {company?.gstin ? <> · GSTIN: {company.gstin}</> : null}
            {company?.phone ? <> · {company.phone}</> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">{title}</div>
          <div className="mt-1 text-[11px] leading-4 text-slate-600">
            <div><b>No.:</b> {p.number}</div>
            <div><b>Date:</b> {fmtDate(p.date)}</div>
            {p.journal && <div><b>Journal:</b> {p.journal.number}</div>}
          </div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4 text-[11px] leading-4">
        <div className={box}>
          <div className={label}>{receipt ? "Received from" : "Paid to"}</div>
          <div className="mt-1 text-sm font-semibold text-slate-900">{p.party?.name ?? "-"}</div>
          {p.party && <div className="text-slate-600">Code {p.party.code}{partyAddress ? ` · ${partyAddress}` : ""}</div>}
          {p.party && (
            <div className="mt-1 text-slate-700">
              <div><b>GSTIN:</b> {p.party.gstin || "Unregistered"}</div>
              <div><b>PAN:</b> {p.party.panNo || "-"}</div>
            </div>
          )}
        </div>
        <div className={box}>
          <div className={label}>Payment details</div>
          <div className="mt-1 text-slate-800"><b>Mode:</b> {paymentModeLabel(p.mode)}</div>
          <div className="text-slate-800">
            <b>{receipt ? "Deposited to" : "Paid from"}:</b>{" "}
            {p.account ? `${p.account.code} · ${p.account.name}` : p.mode === "CASH" ? "Cash in hand" : "Bank"}
          </div>
          {p.account?.bankName && (
            <div className="text-slate-800">
              <b>Bank:</b> {p.account.bankName}{p.account.bankAccountNo ? ` · A/C ${p.account.bankAccountNo}` : ""}{p.account.bankIfsc ? ` · IFSC ${p.account.bankIfsc}` : ""}
            </div>
          )}
          {p.mode === "CHEQUE" && (
            <div className="text-slate-800"><b>Cheque no.:</b> {p.chequeNo || "-"}{p.chequeDate ? ` dated ${fmtDate(p.chequeDate)}` : ""}</div>
          )}
          <div className="text-slate-800"><b>Reference / UTR:</b> {p.reference || "-"}</div>
        </div>
      </div>

      <div className="mt-4">
        <div className={label}>{receipt ? "Invoices settled" : "Bills settled"}</div>
        <table className="mt-1 w-full border-collapse text-[11px]">
          <thead>
            <tr className="bg-slate-100 text-left">
              <th className="border border-slate-300 px-2 py-1">{receipt ? "Invoice" : "Bill"}</th>
              <th className="border border-slate-300 px-2 py-1">Date</th>
              {!receipt && <th className="border border-slate-300 px-2 py-1">Supplier invoice</th>}
              <th className="border border-slate-300 px-2 py-1 text-right">Document total (₹)</th>
              <th className="border border-slate-300 px-2 py-1 text-right">Settled now (₹)</th>
            </tr>
          </thead>
          <tbody>
            {p.documents.length === 0 ? (
              <tr><td colSpan={receipt ? 4 : 5} className="border border-slate-300 px-2 py-3 text-center text-slate-500">On account: not allocated to a document</td></tr>
            ) : p.documents.map((d) => (
              <tr key={`${d.kind}${d.id}`}>
                <td className="border border-slate-300 px-2 py-1">{d.number}</td>
                <td className="whitespace-nowrap border border-slate-300 px-2 py-1">{fmtDate(d.date)}</td>
                {!receipt && <td className="border border-slate-300 px-2 py-1">{d.supplierInvoiceNo || "-"}</td>}
                <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(d.total)}</td>
                <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(d.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-semibold">
              <td colSpan={receipt ? 3 : 4} className="border border-slate-300 px-2 py-1">{receipt ? "Settled against invoices" : "Settled against bills"}</td>
              <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(p.documents.length ? p.allocatedTotal : 0)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className={`mt-3 ${box} text-[12px] leading-5`}>
        <table className="w-full text-[11px]">
          <tbody>
            <tr>
              <td className="py-0.5 text-slate-700">{receipt ? "Amount received from the customer" : "Amount paid to the supplier"}</td>
              <td className="py-0.5 text-right tabular-nums">₹ {money(total)}</td>
            </tr>
            {excess > 0 && p.excessAdvance && (
              <tr>
                <td className="py-0.5 text-slate-700">of which kept as {receipt ? "customer" : "supplier"} advance {p.excessAdvance.number}</td>
                <td className="py-0.5 text-right tabular-nums">₹ {money(excess)}</td>
              </tr>
            )}
            {charges > 0 && (
              <tr>
                <td className="py-0.5 text-slate-700">{receipt ? "Less: bank charges" : "Add: bank charges"}</td>
                <td className="py-0.5 text-right tabular-nums">₹ {money(charges)}</td>
              </tr>
            )}
            {charges > 0 && (
              <tr className="border-t border-slate-300 font-semibold">
                <td className="py-1">{receipt ? "Credited to the bank ledger" : "Debited to the bank ledger"}</td>
                <td className="py-1 text-right tabular-nums">₹ {money(ledgerMoved)}</td>
              </tr>
            )}
          </tbody>
        </table>
        <div className="mt-2 flex items-baseline justify-between border-t border-slate-300 pt-2">
          <span className={label}>{receipt ? "Total received" : "Total paid"}</span>
          <span className="text-lg font-bold tabular-nums text-slate-900">₹ {money(total)}</span>
        </div>
        <div className="mt-0.5 italic text-slate-600">{rupeesInWords(total)}</div>
        {billTds.length > 0 && (
          <div className="mt-2 text-[10px] text-slate-600">
            TDS already deducted on the bills settled (not part of this payment):{" "}
            {billTds.map((d) => `${d.number} ₹ ${money(d.tds)}`).join(" · ")}. Form 16A follows the quarterly TDS return.
          </div>
        )}
        {p.mode === "TDS" && <div className="mt-2 text-[10px] text-slate-600">TDS settlement: the tax withheld is deposited with the government, no money moved to the party.</div>}
      </div>

      {p.notes && (
        <div className={`mt-3 ${box} text-[11px] leading-5`}>
          <div className={label}>Notes</div>
          <div className="mt-1 whitespace-pre-line text-slate-800">{p.notes}</div>
        </div>
      )}

      <div className="mt-8 grid grid-cols-3 gap-6 text-[11px] text-slate-600">
        <div className="border-t border-slate-400 pt-1">Prepared by</div>
        <div className="border-t border-slate-400 pt-1">{receipt ? "Received by (cashier / accounts)" : "Approved by"}</div>
        <div className="border-t border-slate-400 pt-1 text-right">
          {receipt ? `For ${company?.name ?? "the company"} — authorised signatory` : `Receiver's signature (${p.party?.name ?? "payee"})`}
        </div>
      </div>
      <p className="mt-4 text-[10px] text-slate-500">
        {receipt
          ? "Subject to realisation of the cheque / credit to our bank account."
          : "Please acknowledge receipt and quote the voucher number in your statement of account."}
      </p>
      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
