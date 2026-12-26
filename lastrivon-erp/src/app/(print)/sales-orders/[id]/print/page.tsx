import { notFound } from "next/navigation";
import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { rupeesInWords } from "@/lib/words";
import { stateLabel } from "@/lib/partyMaster";
import { buildSalesPrint, consigneeLines, termsLines } from "@/lib/salesPrint";
import { PrintBar } from "../../../PrintBar";

export const dynamic = "force-dynamic";

// Round 6: sales order acknowledgement — customer PO, delivery dates, lines with discount, freight and
// packing, GST split, ship-to and the order terms (the order's own, else Settings → Sales order terms).

const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const pct = (n: number) => `${Number(n.toFixed(2)).toLocaleString("en-IN")}%`;
const cell = "border border-slate-300 px-1.5 py-1";

export default async function SalesOrderPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("sales-orders");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [so, company] = await Promise.all([
    prisma.salesOrder.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        shipToAddress: true,
        quotation: { select: { number: true, date: true } },
        salesperson: { select: { name: true, email: true } },
        lines: { include: { item: { include: { uom: { select: { code: true } } } } }, orderBy: { id: "asc" } },
      },
    }),
    prisma.company.findFirst(),
  ]);
  if (!so) notFound();

  const ourState = company?.stateCode ?? 27;
  const consignee = consigneeLines(so.party, so.shipToAddress);
  const print = buildSalesPrint({
    lines: so.lines, discount: so.discount, freight: so.freight, freightGstRate: so.freightGstRate,
    packing: so.packing, packingGstRate: so.packingGstRate, cgst: so.cgst, sgst: so.sgst, igst: so.igst,
    total: so.total, intraState: (consignee.stateCode ?? so.party.stateCode ?? ourState) === ourState,
  });
  const t = print.totals;
  const terms = termsLines(so.terms, company?.salesOrderTerms);
  const anyLineDelivery = so.lines.some((l) => l.deliveryDate);
  const banner = so.status === "DRAFT"
    ? "Draft — not yet confirmed"
    : so.status === "CANCELLED"
      ? "Cancelled"
      : so.closedAt
        ? `Closed on ${fmtDate(so.closedAt)}`
        : null;

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/sales-orders/${so.id}`} />

      {banner && (
        <div className="mb-3 rounded border border-rose-300 bg-rose-50 px-3 py-1.5 text-center text-[11px] font-semibold uppercase tracking-wide text-rose-700">
          {banner}
        </div>
      )}

      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-3">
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
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">ORDER ACKNOWLEDGEMENT</div>
          <div className="mt-1 text-[11px] leading-5 text-slate-700">
            <div><b>Order No.:</b> {so.number}</div>
            <div><b>Date:</b> {fmtDate(so.date)}</div>
            {so.customerPoNo ? <div><b>Your PO:</b> {so.customerPoNo}{so.customerPoDate ? ` dt. ${fmtDate(so.customerPoDate)}` : ""}</div> : null}
            {so.deliveryDate ? <div><b>Delivery by:</b> {fmtDate(so.deliveryDate)}</div> : null}
            {so.quotation ? <div><b>Against quotation:</b> {so.quotation.number} dt. {fmtDate(so.quotation.date)}</div> : null}
            {so.salesperson ? <div><b>Contact:</b> {so.salesperson.name}</div> : null}
          </div>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-3 text-[11px] leading-4 text-slate-700">
        <div className="rounded border border-slate-300 p-2">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Customer</div>
          <div className="mt-0.5 text-sm font-semibold text-slate-900">{so.party.legalName?.trim() || so.party.name}</div>
          <div>{[so.party.addressLine, so.party.addressLine2].filter(Boolean).join(", ")}</div>
          <div>{[so.party.city, so.party.pincode].filter(Boolean).join(" ")}</div>
          <div><b>GSTIN:</b> {so.party.gstin || "Unregistered"} · <b>State:</b> {stateLabel(so.party.stateCode) || "-"}</div>
        </div>
        <div className="rounded border border-slate-300 p-2">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Ship to</div>
          <div className="mt-0.5 text-sm font-semibold text-slate-900">{consignee.name}</div>
          {consignee.lines.map((l, i) => <div key={i}>{l}</div>)}
          <div><b>GSTIN:</b> {consignee.gstin || "-"} · <b>State:</b> {stateLabel(consignee.stateCode) || "-"}</div>
          {consignee.contact ? <div>{consignee.contact}</div> : null}
        </div>
      </div>

      <p className="mt-3 text-[11px] text-slate-700">
        Dear {so.party.contactPerson || so.party.name}, thank you for your order{so.customerPoNo ? ` ${so.customerPoNo}` : ""}. We acknowledge it as follows:
      </p>

      <table className="mt-2 w-full border-collapse text-[10.5px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className={`${cell} w-6`}>#</th>
            <th className={cell}>Description</th>
            <th className={cell}>HSN</th>
            <th className={`${cell} text-right`}>Qty</th>
            <th className={cell}>UOM</th>
            <th className={`${cell} text-right`}>Rate</th>
            <th className={`${cell} text-right`}>Disc %</th>
            <th className={`${cell} text-right`}>Taxable</th>
            <th className={`${cell} text-right`}>GST %</th>
            <th className={`${cell} text-right`}>Amount</th>
            {anyLineDelivery && <th className={cell}>Delivery</th>}
          </tr>
        </thead>
        <tbody>
          {print.lines.map((l, i) => (
            <tr key={l.no}>
              <td className={cell}>{l.no}</td>
              <td className={cell}>{l.description}{l.code && l.code !== l.description ? <span className="text-slate-500"> · {l.code}</span> : null}</td>
              <td className={cell}>{l.hsn || "-"}</td>
              <td className={`${cell} text-right tabular-nums`}>{qtyFmt(l.qty)}</td>
              <td className={cell}>{l.uom || "-"}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(l.rate)}</td>
              <td className={`${cell} text-right tabular-nums`}>{l.discPct > 0 ? pct(l.discPct) : "-"}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(l.taxable)}</td>
              <td className={`${cell} text-right tabular-nums`}>{pct(l.gstRate)}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(l.amount)}</td>
              {anyLineDelivery && <td className={cell}>{so.lines[i]?.deliveryDate ? fmtDate(so.lines[i].deliveryDate) : so.deliveryDate ? fmtDate(so.deliveryDate) : "-"}</td>}
            </tr>
          ))}
          {print.charges.map((c) => (
            <tr key={c.key}>
              <td className={cell} />
              <td className={cell} colSpan={6}>{c.label}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(c.taxable)}</td>
              <td className={`${cell} text-right tabular-nums`}>{pct(c.gstRate)}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(c.amount)}</td>
              {anyLineDelivery && <td className={cell} />}
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-3 flex justify-between gap-6">
        <div className="w-1/2 text-[11px] text-slate-700">
          <div className="rounded border border-slate-300 p-2">
            <div className="font-semibold">Order value in words</div>
            <div className="mt-0.5 italic">{rupeesInWords(Number(so.total))}</div>
          </div>
          {so.notes ? <p className="mt-2 whitespace-pre-line text-[10.5px] text-slate-600">{so.notes}</p> : null}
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
          <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>Order total</span><span className="tabular-nums">₹{money(so.total)}</span></div>
        </div>
      </div>

      {terms.length > 0 && (
        <div className="mt-3 text-[10.5px] leading-4 text-slate-600" data-testid="so-terms">
          <div className="font-semibold text-slate-700">Terms &amp; conditions</div>
          <ol className="ml-4 list-decimal">
            {terms.map((line, i) => <li key={i}>{line}</li>)}
          </ol>
        </div>
      )}

      <div className="mt-12 flex justify-between text-[11px]">
        <div className="text-center">
          <div className="w-56 border-t border-slate-400 pt-1">Accepted by the customer (sign &amp; stamp)</div>
        </div>
        <div className="text-center">
          <div className="mb-10">For <b>{company?.name ?? "the company"}</b></div>
          <div className="border-t border-slate-400 pt-1">Authorised signatory</div>
        </div>
      </div>

      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
