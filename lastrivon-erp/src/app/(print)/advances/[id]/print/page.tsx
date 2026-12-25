import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { fmtDate } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { rupeesInWords } from "@/lib/words";
import { ADVANCE_STATUS_LABELS, modeLabel } from "@/lib/advances";
import { PrintBar } from "../../../PrintBar";
import { loadAdvance } from "@/server/api/advances";

export const dynamic = "force-dynamic";

/**
 * Advance receipt (customer advance, RECEIVED) or payment voucher (supplier advance, PAID): party,
 * amount in words, mode and reference, the order it is against, TDS withheld and the cash part,
 * adjustments and refunds to date, and the signature blocks.
 */
export default async function AdvancePrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("advances");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [a, company] = await Promise.all([
    loadAdvance(recordId),
    prisma.company.findFirst({ orderBy: { id: "asc" }, select: { name: true, addressLine: true, city: true, pincode: true, gstin: true, phone: true, email: true } }),
  ]);
  if (!a) notFound();

  const received = a.direction === "RECEIVED";
  const title = received ? "ADVANCE RECEIPT" : "PAYMENT VOUCHER";
  const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const box = "rounded border border-slate-300 p-3";
  const label = "text-[10px] font-bold uppercase tracking-wider text-slate-500";
  const cancelled = a.status === "CANCELLED";
  const liveTds = a.tds.filter((t) => t.status !== "CANCELLED");
  const adjustments = a.adjustments.filter((x) => !x.reversedAt);
  const against = [
    a.salesOrder && `Sales order ${a.salesOrder.number}`,
    a.proformaInvoice && `Proforma invoice ${a.proformaInvoice.number}`,
    a.purchaseOrder && `Purchase order ${a.purchaseOrder.number}`,
  ].filter(Boolean).join(" · ");
  const partyAddress = [a.party.addressLine, a.party.city, a.party.pincode].filter(Boolean).join(", ");
  // What moved in cash / bank: the gross amount less the TDS withheld (supplier advances).
  const paid = a.tdsAmount > 0 ? a.cashAmount : a.amount;

  return (
    <div className="bg-white p-8 text-slate-800 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/advances/${a.id}`} />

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
            <div><b>No.:</b> {a.number}</div>
            <div><b>Date:</b> {fmtDate(a.date)}</div>
            <div><b>Status:</b> {ADVANCE_STATUS_LABELS[a.status]}</div>
            {a.payment && <div><b>{received ? "Receipt doc." : "Payment doc."}:</b> {a.payment.number}</div>}
          </div>
        </div>
      </div>

      {cancelled && (
        <div className="mt-3 rounded border-2 border-rose-500 px-3 py-2 text-center text-sm font-bold uppercase tracking-wider text-rose-600">
          Cancelled{a.cancelledAt ? ` on ${fmtDate(a.cancelledAt)}` : ""}{a.cancelReason ? ` — ${a.cancelReason}` : ""}
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-4 text-[11px] leading-4">
        <div className={box}>
          <div className={label}>{received ? "Received from" : "Paid to"}</div>
          <div className="mt-1 text-sm font-semibold text-slate-900">{a.party.name}</div>
          <div className="text-slate-600">Code {a.party.code}{partyAddress ? ` · ${partyAddress}` : ""}</div>
          <div className="mt-1 text-slate-700">
            <div><b>GSTIN:</b> {a.party.gstin || "Unregistered"}</div>
            <div><b>PAN:</b> {a.party.panNo || "-"}</div>
          </div>
        </div>
        <div className={box}>
          <div className={label}>Payment details</div>
          <div className="mt-1 text-slate-800"><b>Mode:</b> {modeLabel(a.mode)}</div>
          <div className="text-slate-800"><b>{a.mode === "CHEQUE" ? "Cheque no." : "Reference / UTR"}:</b> {a.reference || "-"}</div>
          <div className="text-slate-800"><b>Against:</b> {against || "General advance (not linked to an order)"}</div>
          {a.journalEntry && <div className="text-slate-800"><b>Journal:</b> {a.journalEntry.number}</div>}
        </div>
      </div>

      <div className={`mt-3 ${box} text-[12px] leading-5`}>
        <div className="flex items-baseline justify-between">
          <span className={label}>{received ? "Advance received" : a.tdsAmount > 0 ? "Advance (gross, including TDS)" : "Advance paid"}</span>
          <span className="text-lg font-bold tabular-nums text-slate-900">₹ {money(a.amount)}</span>
        </div>
        <div className="mt-0.5 italic text-slate-600">{rupeesInWords(a.amount)}</div>
        {a.tdsAmount > 0 && (
          <table className="mt-2 w-full text-[11px]">
            <tbody>
              {liveTds.map((t) => (
                <tr key={t.id}>
                  <td className="py-0.5 text-slate-700">Less: TDS u/s {t.section} @ {t.rate}% on ₹ {money(t.baseAmount)} ({t.number})</td>
                  <td className="py-0.5 text-right tabular-nums">₹ {money(t.amount)}</td>
                </tr>
              ))}
              {liveTds.length === 0 && (
                <tr><td className="py-0.5 text-slate-700">Less: TDS deducted</td><td className="py-0.5 text-right tabular-nums">₹ {money(a.tdsAmount)}</td></tr>
              )}
              <tr className="border-t border-slate-300 font-semibold">
                <td className="py-1">Net amount paid ({modeLabel(a.mode)})</td>
                <td className="py-1 text-right tabular-nums">₹ {money(paid)}</td>
              </tr>
              <tr><td colSpan={2} className="italic text-slate-600">{rupeesInWords(paid)}</td></tr>
            </tbody>
          </table>
        )}
        {received && (
          <p className="mt-2 text-[10px] text-slate-500">
            Advance received for supply of goods: no GST is charged on it (Notification 66/2017-Central Tax). GST is charged on the tax invoice it is adjusted against.
          </p>
        )}
      </div>

      <div className="mt-4">
        <div className={label}>Adjustments and refunds to date</div>
        <table className="mt-1 w-full border-collapse text-[11px]">
          <thead>
            <tr className="bg-slate-100 text-left">
              <th className="border border-slate-300 px-2 py-1">Date</th>
              <th className="border border-slate-300 px-2 py-1">Entry</th>
              <th className="border border-slate-300 px-2 py-1 text-right">Amount (₹)</th>
            </tr>
          </thead>
          <tbody>
            {adjustments.length === 0 && a.refunds.length === 0 ? (
              <tr><td colSpan={3} className="border border-slate-300 px-2 py-3 text-center text-slate-500">Not adjusted or refunded yet</td></tr>
            ) : (
              <>
                {adjustments.map((x) => (
                  <tr key={`a${x.id}`}>
                    <td className="whitespace-nowrap border border-slate-300 px-2 py-1">{fmtDate(x.date)}</td>
                    <td className="border border-slate-300 px-2 py-1">Adjusted against {x.document ? `${x.document.kind === "invoice" ? "invoice" : "vendor bill"} ${x.document.number}` : "a deleted document"}</td>
                    <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(x.amount)}</td>
                  </tr>
                ))}
                {a.refunds.map((r) => (
                  <tr key={`r${r.id}`}>
                    <td className="whitespace-nowrap border border-slate-300 px-2 py-1">{fmtDate(r.date)}</td>
                    <td className="border border-slate-300 px-2 py-1">{received ? "Refunded to the customer" : "Refund received from the supplier"} ({modeLabel(r.mode)}{r.reference ? ` · ${r.reference}` : ""})</td>
                    <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(r.amount)}</td>
                  </tr>
                ))}
              </>
            )}
          </tbody>
          <tfoot>
            <tr className="font-semibold">
              <td colSpan={2} className="border border-slate-300 px-2 py-1">Unadjusted balance</td>
              <td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{money(a.balance)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      {a.notes && (
        <div className={`mt-3 ${box} text-[11px] leading-5`}>
          <div className={label}>Notes</div>
          <div className="mt-1 whitespace-pre-line text-slate-800">{a.notes}</div>
        </div>
      )}

      <div className="mt-8 grid grid-cols-3 gap-6 text-[11px] text-slate-600">
        <div className="border-t border-slate-400 pt-1">Prepared by</div>
        <div className="border-t border-slate-400 pt-1">{received ? "Received by (cashier / accounts)" : "Approved by"}</div>
        <div className="border-t border-slate-400 pt-1 text-right">
          {received ? `For ${company?.name ?? "the company"} — authorised signatory` : `Receiver's signature (${a.party.name})`}
        </div>
      </div>

      <p className="mt-4 text-[10px] text-slate-500">
        {received
          ? `This receipt acknowledges an advance on account; it is adjusted against the tax invoice(s) raised on ${a.party.name}.`
          : `This voucher records an advance on account; it is adjusted against the supplier's tax invoice(s).${a.tdsAmount > 0 ? " The TDS withheld is deposited with the government and reported in Form 26Q; Form 16A follows." : ""}`}
      </p>
      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
