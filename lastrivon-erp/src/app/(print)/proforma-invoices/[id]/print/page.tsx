import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { fmtDate, todayISO } from "@/lib/format";
import { rupeesInWords } from "@/lib/words";
import { requirePageAccess } from "@/lib/scoping";
import { stateName } from "@/lib/partyMaster";
import { PrintBar } from "../../../PrintBar";
import { loadProforma, proformaView } from "@/server/api/proforma";
import { taxByHsn, taxByRate } from "@/components/proforma/meta";

export const dynamic = "force-dynamic";

const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 3 });
const stateText = (code: number | null | undefined) => (code ? `${String(code).padStart(2, "0")}-${stateName(code) || "State"}` : "-");

const cellCls = "border border-slate-300 px-1.5 py-1";
const numCls = `${cellCls} text-right tabular-nums`;

export default async function ProformaPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("proforma-invoices");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [pi, company] = await Promise.all([loadProforma(recordId), prisma.company.findFirst()]);
  if (!pi) notFound();
  const today = todayISO();
  const v = proformaView(pi, today);
  const party = pi.party;
  const inter = v.interState;
  const rates = taxByRate(v.lines);
  const hsn = taxByHsn(v.lines);
  const companyName = company?.name ?? "Lastrivon ERP";
  const watermark = v.status === "CANCELLED" ? "CANCELLED" : v.displayStatus === "EXPIRED" ? "EXPIRED" : v.status === "DRAFT" ? "DRAFT" : null;

  return (
    <div className="relative bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/proforma-invoices/${v.id}`} />

      {watermark && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden">
          <span className="-rotate-[30deg] select-none text-[110px] font-black tracking-widest text-slate-200/70">{watermark}</span>
        </div>
      )}

      <div className="relative">
        {/* company header */}
        <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
          <div>
            <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{companyName}</div>
            <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
              {[company?.addressLine, company?.city, company?.pincode].filter(Boolean).join(", ")}
              <div>GSTIN: <b>{company?.gstin || "-"}</b> · State: {stateText(company?.stateCode ?? null)}</div>
              {company?.phone || company?.email ? <div>{[company?.phone, company?.email].filter(Boolean).join(" · ")}</div> : null}
            </div>
          </div>
          <div className="text-right">
            <div className="text-lg font-bold tracking-wide text-slate-900">PROFORMA INVOICE</div>
            <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-rose-700">This is not a tax invoice</div>
            <div className="mt-1 text-[11px] leading-4 text-slate-600">
              <div><b>Proforma No.:</b> {v.number}</div>
              <div><b>Date:</b> {fmtDate(v.date)}</div>
              <div><b>Valid until:</b> {v.validUntil ? fmtDate(v.validUntil) : "-"}</div>
              {v.customerRef ? <div><b>Your ref.:</b> {v.customerRef}</div> : null}
              {v.quotation ? <div><b>Quotation:</b> {v.quotation.number}</div> : null}
              {v.salesOrder ? <div><b>Sales order:</b> {v.salesOrder.number}</div> : null}
            </div>
          </div>
        </div>

        {/* bill to / place of supply */}
        <div className="mt-4 grid grid-cols-2 gap-4">
          <div className="rounded border border-slate-200 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Bill To</div>
            <div className="mt-1 text-sm font-semibold text-slate-900">{party.legalName || party.name}</div>
            <div className="text-[11px] leading-4 text-slate-600">
              {[party.addressLine, party.city, party.pincode].filter(Boolean).join(", ") || null}
              <div>GSTIN: <b>{party.gstin || "Unregistered"}</b></div>
              <div>State: {stateText(party.stateCode)}</div>
            </div>
          </div>
          <div className="rounded border border-slate-200 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Place of Supply / Tax</div>
            <div className="mt-1 text-sm text-slate-800">{stateText(v.placeOfSupplyStateCode)}</div>
            <div className="text-[11px] leading-4 text-slate-600">
              {inter ? "Inter-state supply — IGST" : "Intra-state supply — CGST + SGST"}
              {v.advanceRequestedAmount !== null && (
                <div className="mt-1 font-semibold text-slate-800">
                  Advance requested: ₹{money(v.advanceRequestedAmount)}{v.advanceRequestedPct !== null ? ` (${v.advanceRequestedPct}% of the total)` : ""}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* lines */}
        <table className="mt-5 w-full border-collapse text-[10.5px]">
          <thead>
            <tr className="bg-slate-100 text-left">
              <th className={cellCls}>#</th>
              <th className={cellCls}>Description</th>
              <th className={cellCls}>HSN / SAC</th>
              <th className={`${cellCls} text-right`}>Qty</th>
              <th className={cellCls}>UOM</th>
              <th className={`${cellCls} text-right`}>Rate</th>
              <th className={`${cellCls} text-right`}>Disc %</th>
              <th className={`${cellCls} text-right`}>Taxable</th>
              <th className={`${cellCls} text-right`}>GST %</th>
              {inter
                ? <th className={`${cellCls} text-right`}>IGST</th>
                : <><th className={`${cellCls} text-right`}>CGST</th><th className={`${cellCls} text-right`}>SGST</th></>}
              <th className={`${cellCls} text-right`}>Total</th>
            </tr>
          </thead>
          <tbody>
            {v.lines.map((l, i) => (
              <tr key={l.id} className="align-top">
                <td className={cellCls}>{i + 1}</td>
                <td className={cellCls}>
                  {l.description}
                  {l.itemCode && l.itemCode !== l.description ? <div className="text-[9.5px] text-slate-500">{l.itemCode}</div> : null}
                </td>
                <td className={cellCls}>{l.hsnCode ?? "-"}</td>
                <td className={numCls}>{qtyFmt(l.qty)}</td>
                <td className={cellCls}>{l.uom ?? "-"}</td>
                <td className={numCls}>{money(l.rate)}</td>
                <td className={numCls}>{l.discountPct ? `${l.discountPct}` : "-"}</td>
                <td className={numCls}>{money(l.taxableValue)}</td>
                <td className={numCls}>{l.gstRate}</td>
                {inter
                  ? <td className={numCls}>{money(l.igst)}</td>
                  : <><td className={numCls}>{money(l.cgst)}</td><td className={numCls}>{money(l.sgst)}</td></>}
                <td className={numCls}>{money(l.lineTotal)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        {/* totals */}
        <div className="mt-4 flex justify-between gap-6">
          <div className="w-1/2 space-y-3 text-[11px] text-slate-700">
            <div className="rounded border border-slate-300 p-2">
              <div className="font-semibold">Amount in words</div>
              <div className="mt-0.5 italic">{rupeesInWords(v.total)}</div>
            </div>
            <table className="w-full border-collapse text-[10px]">
              <thead>
                <tr className="bg-slate-50 text-left">
                  <th className={cellCls}>HSN / SAC</th>
                  <th className={`${cellCls} text-right`}>Qty</th>
                  <th className={`${cellCls} text-right`}>GST %</th>
                  <th className={`${cellCls} text-right`}>Taxable</th>
                  <th className={`${cellCls} text-right`}>Tax</th>
                </tr>
              </thead>
              <tbody>
                {hsn.map((h) => (
                  <tr key={`${h.hsn}-${h.gstRate}`}>
                    <td className={cellCls}>{h.hsn}</td>
                    <td className={numCls}>{qtyFmt(h.qty)}</td>
                    <td className={numCls}>{h.gstRate}</td>
                    <td className={numCls}>{money(h.taxable)}</td>
                    <td className={numCls}>{money(h.tax)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="w-64 text-[12px]">
            <div className="flex justify-between border-b border-slate-200 py-1"><span>Subtotal</span><span className="tabular-nums">₹{money(v.subtotal)}</span></div>
            {v.discountTotal > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>Discount</span><span className="tabular-nums">-₹{money(v.discountTotal)}</span></div>}
            <div className="flex justify-between border-b border-slate-200 py-1 font-medium"><span>Taxable value</span><span className="tabular-nums">₹{money(v.taxable)}</span></div>
            {inter
              ? <div className="flex justify-between border-b border-slate-200 py-1"><span>IGST</span><span className="tabular-nums">₹{money(v.igstTotal)}</span></div>
              : rates.length > 1
                ? rates.map((g) => (
                  <div key={g.rate} className="flex justify-between border-b border-slate-200 py-1">
                    <span>CGST {g.rate / 2}% + SGST {g.rate / 2}%</span><span className="tabular-nums">₹{money(g.cgst + g.sgst)}</span>
                  </div>
                ))
                : <>
                  <div className="flex justify-between border-b border-slate-200 py-1"><span>CGST</span><span className="tabular-nums">₹{money(v.cgstTotal)}</span></div>
                  <div className="flex justify-between border-b border-slate-200 py-1"><span>SGST</span><span className="tabular-nums">₹{money(v.sgstTotal)}</span></div>
                </>}
            {v.roundOff !== 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>Round off</span><span className="tabular-nums">{v.roundOff > 0 ? "" : "-"}₹{money(Math.abs(v.roundOff))}</span></div>}
            <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>Total</span><span className="tabular-nums">₹{money(v.total)}</span></div>
            {v.advanceRequestedAmount !== null && (
              <div className="flex justify-between py-1 font-semibold"><span>Advance payable</span><span className="tabular-nums">₹{money(v.advanceRequestedAmount)}</span></div>
            )}
          </div>
        </div>

        {/* bank details, terms */}
        <div className="mt-5 grid grid-cols-2 gap-4 text-[11px] leading-4 text-slate-700">
          <div className="rounded border border-slate-300 p-2">
            <div className="font-semibold">Bank details for payment</div>
            {(() => {
              // Round 3 (C4): the company's bank account from Settings, as on the quotation print.
              const bank = company
                ? [
                  company.bankName ? ["Bank", company.bankName] : null,
                  company.bankAccountNo ? ["A/c name", companyName] : null,
                  company.bankAccountNo ? ["A/c no.", company.bankAccountNo] : null,
                  company.bankIfsc ? ["IFSC", company.bankIfsc] : null,
                  company.bankBranch ? ["Branch", company.bankBranch] : null,
                  company.upiId ? ["UPI", company.upiId] : null,
                ].filter((r): r is string[] => r !== null)
                : [];
              return bank.length > 0 ? (
                <table className="mt-1 text-[11px]" data-testid="proforma-bank">
                  <tbody>
                    {bank.map(([k, val]) => (
                      <tr key={k}><td className="pr-3 align-top text-slate-500">{k}</td><td className="font-medium text-slate-800">{val}</td></tr>
                    ))}
                  </tbody>
                </table>
              ) : null;
            })()}
            <div className="mt-0.5 whitespace-pre-line">{v.paymentInstructions || `Payable to ${companyName}. Please quote ${v.number} as the payment reference.`}</div>
          </div>
          <div className="rounded border border-slate-300 p-2">
            <div className="font-semibold">Terms and conditions</div>
            <div className="mt-0.5 whitespace-pre-line">{v.terms || "-"}</div>
          </div>
        </div>

        <div className="mt-3 text-[10px] leading-4 text-slate-500">
          This proforma invoice is an offer, not a tax invoice; no GST is payable on it. It is valid until {v.validUntil ? fmtDate(v.validUntil) : "further notice"}.
          The tax invoice is issued at the time of supply.
          {v.status === "CANCELLED" ? ` Cancelled on ${fmtDate(v.cancelledAt)}${v.cancelReason ? `: ${v.cancelReason}` : ""}.` : ""}
        </div>

        <div className="mt-14 flex justify-between text-[11px]">
          <div className="text-slate-500">Customer acceptance<br /><span className="mt-8 inline-block border-t border-slate-400 pt-1">Signature and seal</span></div>
          <div className="text-center">
            <div className="mb-10">For <b>{companyName}</b></div>
            <div className="border-t border-slate-400 pt-1">Authorised signatory</div>
          </div>
        </div>
      </div>

      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
