import Link from "next/link";
import QRCode from "qrcode";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { posInt } from "@/lib/api";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { PrintBar } from "../../../PrintBar";
import { rupeesInWords } from "@/lib/words";
import { requirePageAccess } from "@/lib/scoping";
import { findJobworkTransaction } from "@/server/api/jobworkTransactions";
import { effectiveInvoiceStatus, invoiceCreditBalance, invoiceOutstanding } from "@/lib/invoice";
import { stateLabel } from "@/lib/partyMaster";
import { SUPPLY_TYPE_LABELS, buildSalesPrint, consigneeLines, isLutSupply, termsLines } from "@/lib/salesPrint";

export const dynamic = "force-dynamic";

// Round 6: GST tax invoice print — HSN / UOM / discount / taxable / GST per line, freight and packing,
// HSN-wise summary, bill-to and ship-to, place of supply, LUT note, terms and footer, IRN with the
// signed QR (SVG rendered on the server) and the original / duplicate / triplicate copies (Rule 48).

const COPIES = {
  original: "ORIGINAL FOR RECIPIENT",
  duplicate: "DUPLICATE FOR TRANSPORTER",
  triplicate: "TRIPLICATE FOR SUPPLIER",
} as const;
type CopyKey = keyof typeof COPIES;

const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const pct = (n: number) => `${Number(n.toFixed(2)).toLocaleString("en-IN")}%`;
const cell = "border border-slate-300 px-1.5 py-1";

/** The signed QR as an inline SVG (null when absent or too long for a QR code). */
async function qrSvg(text: string | null | undefined): Promise<string | null> {
  if (!text?.trim()) return null;
  try {
    return await QRCode.toString(text.trim(), { type: "svg", errorCorrectionLevel: "L", margin: 1 });
  } catch {
    return null;
  }
}

export default async function InvoicePrintPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePageAccess("invoices");
  const { id } = await params;
  const sp = await searchParams;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [inv, company] = await Promise.all([
    prisma.salesInvoice.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        shipToAddress: true,
        lines: { include: { item: { include: { uom: { select: { code: true } } } } }, orderBy: { id: "asc" } },
        salesperson: { select: { name: true } },
        salesOrder: { select: { number: true, customerPoNo: true, customerPoDate: true, salesperson: { select: { name: true } } } },
      },
    }),
    prisma.company.findFirst(),
  ]);
  if (!inv) notFound();
  const transaction = inv.transactionId ? await findJobworkTransaction(inv.transactionId) : null;
  const qr = await qrSvg(inv.irn && !inv.irnCancelledAt ? inv.signedQr : null);

  // Customer PO: the invoice's own reference first, else the sales order's (its date only belongs to that PO).
  const so = inv.salesOrder;
  const customerPoNo = inv.customerPoNo?.trim() || so?.customerPoNo?.trim() || null;
  const customerPoDate = so?.customerPoDate && so.customerPoNo?.trim() === customerPoNo ? so.customerPoDate : null;
  const salespersonName = inv.salesperson?.name ?? so?.salesperson?.name ?? null;
  // Bank block (Settings → Bank details): printed only once an account number or a UPI ID is set.
  const bank = company && (company.bankAccountNo || company.upiId) ? company : null;

  const consignee = consigneeLines(inv.party, inv.shipToAddress);
  const posState = inv.placeOfSupplyStateCode ?? consignee.stateCode ?? inv.party.stateCode ?? company?.stateCode ?? null;
  const ourState = company?.stateCode ?? 27;
  const print = buildSalesPrint({
    lines: inv.lines, discount: inv.discount, freight: inv.freight, freightGstRate: inv.freightGstRate,
    packing: inv.packing, packingGstRate: inv.packingGstRate, cgst: inv.cgst, sgst: inv.sgst, igst: inv.igst,
    roundOff: inv.roundOff, total: inv.total, intraState: (posState ?? ourState) === ourState,
  });
  const t = print.totals;
  const lut = isLutSupply(inv.supplyType);
  const terms = termsLines(inv.terms, company?.invoiceTerms);
  const status = effectiveInvoiceStatus(inv);

  const rawCopy = Array.isArray(sp.copy) ? sp.copy[0] : sp.copy;
  const selected: CopyKey[] = rawCopy && rawCopy in COPIES ? [rawCopy as CopyKey] : (Object.keys(COPIES) as CopyKey[]);
  const copyLink = (key: CopyKey | "all", label: string) => {
    const active = key === "all" ? selected.length > 1 : selected.length === 1 && selected[0] === key;
    return (
      <Link key={key} href={key === "all" ? `/invoices/${inv.id}/print` : `/invoices/${inv.id}/print?copy=${key}`}
        className={`rounded-md px-2.5 py-1 text-xs font-medium ring-1 ${active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"}`}>
        {label}
      </Link>
    );
  };
  const taxCols = print.intraState ? 2 : 1;

  return (
    <div style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <div className="px-8 pt-8 print:hidden">
        <PrintBar backHref={`/invoices/${inv.id}`} />
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500">Copies:</span>
          {copyLink("all", "All three")}
          {copyLink("original", "Original")}
          {copyLink("duplicate", "Duplicate")}
          {copyLink("triplicate", "Triplicate")}
        </div>
        {inv.status === "DRAFT" && (
          <p className="mb-4 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
            This invoice is still a draft — issue it before sending. Draft prints are marked “not valid”.
          </p>
        )}
      </div>

      {selected.map((copy, idx) => (
        <section key={copy} className={`relative bg-white p-8 print:p-0 ${idx < selected.length - 1 ? "mb-6 print:mb-0 inv-page-break" : ""}`}>
          {(inv.status === "DRAFT" || inv.status === "CANCELLED") && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden>
              <span className="-rotate-12 select-none text-7xl font-black uppercase tracking-widest text-rose-500/15">
                {inv.status === "DRAFT" ? "Draft — not valid" : "Cancelled"}
              </span>
            </div>
          )}

          <div className="mb-1 flex items-center justify-end text-[10px] font-semibold tracking-wider text-slate-500">
            <span className="rounded border border-slate-500 px-1.5 py-0.5 text-slate-700">{COPIES[copy]}</span>
          </div>

          {/* company header */}
          <div className="flex items-start justify-between gap-4 border-b-2 border-slate-800 pb-3">
            <div>
              <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
              <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
                {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
                <br />
                <b>GSTIN:</b> {company?.gstin || "-"} · <b>State:</b> {stateLabel(company?.stateCode) || "-"}
                {company?.pan ? <> · <b>PAN:</b> {company.pan}</> : null}
                <br />
                {[company?.phone, company?.email, company?.website].filter(Boolean).join(" · ")}
              </div>
            </div>
            <div className="flex items-start gap-3">
              <div className="text-right">
                <div className="text-lg font-bold text-slate-900">TAX INVOICE</div>
                <div className="mt-1 text-[11px] leading-5 text-slate-700">
                  <div><b>Invoice No.:</b> {inv.number}</div>
                  <div><b>Date:</b> {fmtDate(inv.date)}</div>
                  {inv.dueDate ? <div><b>Due:</b> {fmtDate(inv.dueDate)}</div> : null}
                  {customerPoNo ? <div><b>Customer PO:</b> {customerPoNo}{customerPoDate ? ` dt. ${fmtDate(customerPoDate)}` : ""}</div> : null}
                  {so ? <div><b>Sales order:</b> {so.number}</div> : null}
                  {salespersonName ? <div><b>Salesperson:</b> {salespersonName}</div> : null}
                </div>
              </div>
              {qr ? (
                <div className="h-28 w-28 shrink-0 [&>svg]:h-full [&>svg]:w-full" role="img" aria-label="e-Invoice signed QR code"
                  dangerouslySetInnerHTML={{ __html: qr }} />
              ) : null}
            </div>
          </div>

          {inv.irn ? (
            <div className="mt-2 rounded border border-slate-300 px-2 py-1 text-[10px] leading-4 text-slate-700" data-testid="invoice-irn">
              <b>IRN:</b> <span className="break-all font-mono">{inv.irn}</span>
              <span className="ml-3"><b>Ack No.:</b> {inv.ackNo ?? "-"}</span>
              <span className="ml-3"><b>Ack Date:</b> {fmtDateTime(inv.ackDate)}</span>
              {inv.irnCancelledAt ? <span className="ml-3 font-semibold text-rose-700">IRN cancelled {fmtDateTime(inv.irnCancelledAt)}</span> : null}
            </div>
          ) : null}

          {/* bill to / ship to */}
          <div className="mt-3 grid grid-cols-3 gap-3 text-[11px] leading-4 text-slate-700">
            <div className="rounded border border-slate-300 p-2">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Bill to (buyer)</div>
              <div className="mt-0.5 text-sm font-semibold text-slate-900">{inv.party.legalName?.trim() || inv.party.name}</div>
              <div>{[inv.party.addressLine, inv.party.addressLine2].filter(Boolean).join(", ")}</div>
              <div>{[inv.party.city, inv.party.pincode].filter(Boolean).join(" ")}</div>
              <div><b>GSTIN:</b> {inv.party.gstin || "Unregistered"}</div>
              <div><b>State:</b> {stateLabel(inv.party.stateCode) || "-"}</div>
            </div>
            <div className="rounded border border-slate-300 p-2">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Ship to (consignee)</div>
              <div className="mt-0.5 text-sm font-semibold text-slate-900">{consignee.name}</div>
              {consignee.lines.map((l, i) => <div key={i}>{l}</div>)}
              <div><b>GSTIN:</b> {consignee.gstin || "-"}</div>
              <div><b>State:</b> {stateLabel(consignee.stateCode) || "-"}</div>
              {consignee.contact ? <div>{consignee.contact}</div> : null}
            </div>
            <div className="rounded border border-slate-300 p-2">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Supply</div>
              <div><b>Place of supply:</b> {stateLabel(posState) || "-"}</div>
              <div><b>Supply type:</b> {SUPPLY_TYPE_LABELS[inv.supplyType] ?? inv.supplyType}</div>
              <div><b>Tax:</b> {print.taxed ? (print.intraState ? "CGST + SGST" : "IGST") : "Nil"}</div>
              <div><b>Reverse charge:</b> No</div>
              {inv.status !== "ISSUED" ? <div><b>Status:</b> {status.replace(/_/g, " ")}</div> : null}
            </div>
          </div>

          {transaction && (
            <div className="mt-3 rounded border border-slate-200 p-2 text-[11px] leading-5 text-slate-600">
              <div className="font-bold uppercase tracking-wider text-slate-500">Linked Jobwork Transaction</div>
              <div><b>Transaction:</b> {transaction.number} · <b>Inward Party:</b> {transaction.inwardParty.name} · <b>Outward Party:</b> {transaction.outwardParty.name}</div>
              <div><b>Original Bill To:</b> {transaction.originalBillToParty.name} · <b>Invoice Bill To (historical):</b> {inv.party.name}</div>
              <div><b>Jobcard:</b> {transaction.jobcards.find((card) => card.id === inv.jobcardId)?.number ?? "-"} · <b>Inward ID:</b> {transaction.jobcards.find((card) => card.id === inv.jobcardId)?.inwardMovementId ?? "-"} · <b>Dispatch:</b> {transaction.dispatches.map((dispatch) => dispatch.number).join(", ") || "-"}</div>
            </div>
          )}

          {/* lines */}
          <table className="mt-3 w-full border-collapse text-[10.5px]">
            <thead>
              <tr className="bg-slate-100 text-left">
                <th className={`${cell} w-6`}>#</th>
                <th className={cell}>Description</th>
                <th className={cell}>HSN/SAC</th>
                <th className={cell}>UOM</th>
                <th className={`${cell} text-right`}>Qty</th>
                <th className={`${cell} text-right`}>Rate</th>
                <th className={`${cell} text-right`}>Disc %</th>
                <th className={`${cell} text-right`}>Taxable</th>
                <th className={`${cell} text-right`}>GST %</th>
                <th className={`${cell} text-right`}>GST ₹</th>
                <th className={`${cell} text-right`}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {print.lines.map((l) => (
                <tr key={l.no}>
                  <td className={cell}>{l.no}</td>
                  <td className={cell}>{l.description}{l.code && l.code !== l.description ? <span className="text-slate-500"> · {l.code}</span> : null}</td>
                  <td className={cell}>{l.hsn || "-"}</td>
                  <td className={cell}>{l.uom || "-"}</td>
                  <td className={`${cell} text-right tabular-nums`}>{qtyFmt(l.qty)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(l.rate)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{l.discPct > 0 ? pct(l.discPct) : "-"}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(l.taxable)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{pct(l.gstRate)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(l.gst)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(l.amount)}</td>
                </tr>
              ))}
              {print.charges.map((c) => (
                <tr key={c.key}>
                  <td className={cell} />
                  <td className={cell} colSpan={6}>{c.label}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(c.taxable)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{pct(c.gstRate)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(c.gst)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(c.amount)}</td>
                </tr>
              ))}
              <tr className="font-semibold">
                <td className={cell} colSpan={7}>Total</td>
                <td className={`${cell} text-right tabular-nums`}>{money(t.taxable)}</td>
                <td className={cell} />
                <td className={`${cell} text-right tabular-nums`}>{money(t.tax)}</td>
                <td className={`${cell} text-right tabular-nums`}>{money(t.taxable + t.tax)}</td>
              </tr>
            </tbody>
          </table>
          {t.headerDiscount > 0 ? (
            <div className="mt-1 text-[10px] text-slate-500">Taxable value per line is after its share of the ₹{money(t.headerDiscount)} invoice discount.</div>
          ) : null}

          {/* totals */}
          <div className="mt-3 flex justify-between gap-6">
            <div className="w-1/2 text-[11px] text-slate-700">
              <div className="rounded border border-slate-300 p-2">
                <div className="font-semibold">Amount in words</div>
                <div className="mt-0.5 italic">{rupeesInWords(Number(inv.total))}</div>
              </div>
              {lut ? (
                <div className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-[10.5px] leading-4 text-amber-900" data-testid="invoice-lut-note">
                  Supply meant for {inv.supplyType === "SEZWOP" ? "SEZ unit / developer" : "export"} under Letter of Undertaking
                  {inv.lutNumber ? <> No. <b>{inv.lutNumber}</b></> : null} without payment of integrated tax.
                </div>
              ) : null}
            </div>
            <div className="w-64 text-[12px]">
              {print.anyLineDiscount && <div className="flex justify-between border-b border-slate-200 py-1"><span>Gross value</span><span className="tabular-nums">₹{money(t.gross)}</span></div>}
              {print.anyLineDiscount && <div className="flex justify-between border-b border-slate-200 py-1"><span>Less: line discounts</span><span className="tabular-nums">-₹{money(t.lineDiscount)}</span></div>}
              <div className="flex justify-between border-b border-slate-200 py-1"><span>Subtotal</span><span className="tabular-nums">₹{money(t.afterLineDiscount)}</span></div>
              {t.headerDiscount > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>Less: discount</span><span className="tabular-nums">-₹{money(t.headerDiscount)}</span></div>}
              {print.charges.map((c) => (
                <div key={c.key} className="flex justify-between border-b border-slate-200 py-1"><span>{c.label}</span><span className="tabular-nums">₹{money(c.taxable)}</span></div>
              ))}
              <div className="flex justify-between border-b border-slate-200 py-1 font-medium"><span>Taxable value</span><span className="tabular-nums">₹{money(t.taxable)}</span></div>
              {t.cgst > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>CGST</span><span className="tabular-nums">₹{money(t.cgst)}</span></div>}
              {t.sgst > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>SGST</span><span className="tabular-nums">₹{money(t.sgst)}</span></div>}
              {t.igst > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>IGST</span><span className="tabular-nums">₹{money(t.igst)}</span></div>}
              {t.roundOff !== 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>Round off</span><span className="tabular-nums">{t.roundOff > 0 ? "" : "-"}₹{money(Math.abs(t.roundOff))}</span></div>}
              <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>Grand total</span><span className="tabular-nums">₹{money(inv.total)}</span></div>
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

          {/* HSN-wise summary */}
          {print.taxed && print.hsn.length > 0 && (
            <table className="mt-3 w-full border-collapse text-[10px]" data-testid="invoice-hsn-summary">
              <thead>
                <tr className="bg-slate-100 text-left">
                  <th className={cell}>HSN/SAC</th>
                  <th className={`${cell} text-right`}>Taxable value</th>
                  <th className={`${cell} text-right`}>Rate</th>
                  {print.intraState ? (
                    <>
                      <th className={`${cell} text-right`}>CGST</th>
                      <th className={`${cell} text-right`}>SGST</th>
                    </>
                  ) : <th className={`${cell} text-right`}>IGST</th>}
                  <th className={`${cell} text-right`}>Total tax</th>
                </tr>
              </thead>
              <tbody>
                {print.hsn.map((h) => (
                  <tr key={`${h.hsn}|${h.gstRate}`}>
                    <td className={cell}>{h.hsn}</td>
                    <td className={`${cell} text-right tabular-nums`}>{money(h.taxable)}</td>
                    <td className={`${cell} text-right tabular-nums`}>{pct(h.gstRate)}</td>
                    {print.intraState ? (
                      <>
                        <td className={`${cell} text-right tabular-nums`}>{money(h.cgst)}</td>
                        <td className={`${cell} text-right tabular-nums`}>{money(h.sgst)}</td>
                      </>
                    ) : <td className={`${cell} text-right tabular-nums`}>{money(h.igst)}</td>}
                    <td className={`${cell} text-right tabular-nums`}>{money(h.tax)}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td className={cell}>Total</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(print.hsn.reduce((s, h) => s + h.taxable, 0))}</td>
                  <td className={cell} />
                  {Array.from({ length: taxCols }, (_, i) => (
                    <td key={i} className={`${cell} text-right tabular-nums`}>
                      {money(print.hsn.reduce((s, h) => s + (print.intraState ? (i === 0 ? h.cgst : h.sgst) : h.igst), 0))}
                    </td>
                  ))}
                  <td className={`${cell} text-right tabular-nums`}>{money(print.hsn.reduce((s, h) => s + h.tax, 0))}</td>
                </tr>
              </tbody>
            </table>
          )}

          {terms.length > 0 && (
            <div className="mt-3 text-[10px] leading-4 text-slate-600" data-testid="invoice-terms">
              <div className="font-semibold text-slate-700">Terms &amp; conditions</div>
              <ol className="ml-4 list-decimal">
                {terms.map((line, i) => <li key={i}>{line}</li>)}
              </ol>
            </div>
          )}
          <div className="mt-2 text-[10px] leading-4 text-slate-500">
            Declaration: We declare that this invoice shows the actual price of the goods/services described and that all
            particulars are true and correct.
          </div>

          <div className="mt-10 flex justify-between text-[11px]">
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
          {company?.invoiceFooter ? (
            <div className="mt-4 border-t border-slate-200 pt-1 text-center text-[10px] text-slate-500" data-testid="invoice-footer">{company.invoiceFooter}</div>
          ) : null}
        </section>
      ))}

      <style>{`@media print { @page { size: A4; margin: 12mm } .inv-page-break { break-after: page; page-break-after: always; } }`}</style>
    </div>
  );
}
