import { notFound } from "next/navigation";
import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { rupeesInWords } from "@/lib/words";
import { stateName } from "@/lib/partyMaster";
import { PrintBar } from "../../../PrintBar";

export const dynamic = "force-dynamic";

const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyText = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const stateText = (code: number | null | undefined) => (code ? `${String(code).padStart(2, "0")} · ${stateName(code) || "State"}` : null);
const NOT_ISSUED = new Set(["DRAFT", "PENDING_APPROVAL", "REJECTED", "CANCELLED"]);

/**
 * Round 6: purchase order print (A4). Company with GSTIN / PAN, supplier with GSTIN, ship-to, PO number
 * and amendment, dates, lines with HSN, qty, UOM, rate, discount, taxable value, GST % and the line's
 * delivery date, freight and P&F, the CGST / SGST / IGST split, the total in words, terms and the
 * signatory. An order that is not approved prints with a "not an order" banner.
 */
export default async function PurchaseOrderPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("purchase-orders");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [po, company] = await Promise.all([
    prisma.purchaseOrder.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        project: { select: { code: true, name: true } },
        lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true, name: true, hsnCode: true, uom: { select: { code: true } } } } } },
      },
    }),
    prisma.company.findFirst({ orderBy: { id: "asc" } }),
  ]);
  if (!po) notFound();
  const people = await prisma.user.findMany({
    where: { id: { in: [po.createdById, po.approvedById].filter((v): v is number => typeof v === "number") } },
    select: { id: true, name: true },
  });
  const nameOf = (uid: number | null) => (uid ? people.find((p) => p.id === uid)?.name ?? null : null);

  const r2 = (n: number) => Math.round(n * 100) / 100;
  const taxable = r2(po.lines.reduce((s, l) => s + Number(l.amount), 0));
  const lineDiscount = r2(Math.max(0, Number(po.subtotal) - Number(po.discount) - taxable));
  const anyDiscount = po.lines.some((l) => Number(l.discountPct) > 0);
  const intra = Number(po.igst) <= 0;
  const p = po.party;
  const supplierAddress = [p.addressLine, p.addressLine2, p.city, p.pincode].filter(Boolean).join(", ");
  const companyAddress = [company?.addressLine, company?.city, company?.pincode].filter(Boolean).join(", ");
  const shipToState = stateText(po.shipToStateCode);
  const notIssued = NOT_ISSUED.has(po.status);

  const totals: [string, number][] = [
    ["Subtotal", Number(po.subtotal)],
    ...(lineDiscount > 0.005 ? [["Less: line discounts", -lineDiscount] as [string, number]] : []),
    ...(Number(po.discount) > 0 ? [["Less: discount", -Number(po.discount)] as [string, number]] : []),
    ["Taxable value", taxable],
    ...(Number(po.freight) > 0 ? [[`Freight (GST ${Number(po.freightGstRate)}%)`, Number(po.freight)] as [string, number]] : []),
    ...(Number(po.pnf) > 0 ? [[`Packing & forwarding (GST ${Number(po.pnfGstRate)}%)`, Number(po.pnf)] as [string, number]] : []),
    ...(intra
      ? [["CGST", Number(po.cgst)] as [string, number], ["SGST", Number(po.sgst)] as [string, number]]
      : [["IGST", Number(po.igst)] as [string, number]]),
  ];
  const cell = "border border-slate-300 px-2 py-1.5";

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/purchase-orders/${po.id}`} />

      {/* company header */}
      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
            {companyAddress}
            {company?.gstin ? <div>GSTIN: {company.gstin}{company.pan ? <> · PAN: {company.pan}</> : null}</div> : company?.pan ? <div>PAN: {company.pan}</div> : null}
            {company?.phone || company?.email ? <div>{[company?.phone, company?.email].filter(Boolean).join(" · ")}</div> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">PURCHASE ORDER</div>
          <div className="mt-1 text-[11px] text-slate-600">
            <div><b>PO No.:</b> {po.number}</div>
            {po.amendmentNo > 0 ? <div><b>Amendment No.:</b> {po.amendmentNo}{po.amendedAt ? ` dt. ${fmtDate(po.amendedAt)}` : ""}</div> : null}
            <div><b>Date:</b> {fmtDate(po.date)}</div>
            {po.expectedDate ? <div><b>Delivery by:</b> {fmtDate(po.expectedDate)}</div> : null}
            {po.project ? <div><b>Project:</b> {po.project.code}</div> : null}
          </div>
        </div>
      </div>

      {notIssued && (
        <div className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-center text-[11px] font-semibold uppercase tracking-wide text-amber-800">
          {po.status === "CANCELLED" ? "Cancelled — not valid as an order" : "Not approved — not valid as an order"}
        </div>
      )}

      {/* supplier / ship to */}
      <div className="mt-4 grid grid-cols-2 gap-4">
        <div className="rounded border border-slate-200 p-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Supplier</div>
          <div className="mt-1 text-sm font-semibold text-slate-900">{p.legalName || p.name}</div>
          <div className="text-[11px] leading-4 text-slate-600">
            {supplierAddress}
            {p.gstin ? <div>GSTIN: {p.gstin}</div> : <div>GSTIN: unregistered</div>}
            {p.stateCode ? <div>State: {stateText(p.stateCode)}</div> : null}
            {p.contactPerson || p.phone ? <div>{[p.contactPerson, p.mobile || p.phone].filter(Boolean).join(" · ")}</div> : null}
          </div>
        </div>
        <div className="rounded border border-slate-200 p-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Ship To</div>
          {po.shipToName || po.shipToAddress || po.shipToStateCode ? (
            <>
              <div className="mt-1 text-sm font-semibold text-slate-900">{po.shipToName ?? company?.name}</div>
              <div className="text-[11px] leading-4 text-slate-600">
                {po.shipToAddress}
                {shipToState ? <div>State: {shipToState}</div> : null}
              </div>
            </>
          ) : (
            <>
              <div className="mt-1 text-sm font-semibold text-slate-900">{company?.name ?? "Our works"}</div>
              <div className="text-[11px] leading-4 text-slate-600">
                {companyAddress}
                {company?.stateCode ? <div>State: {stateText(company.stateCode)}</div> : null}
              </div>
            </>
          )}
          <div className="mt-1 text-[11px] text-slate-500">Tax: {intra ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}</div>
        </div>
      </div>

      {/* lines */}
      <table className="mt-5 w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className={`${cell} font-semibold`}>#</th>
            <th className={`${cell} font-semibold`}>Item / description</th>
            <th className={`${cell} font-semibold`}>HSN</th>
            <th className={`${cell} text-right font-semibold`}>Qty</th>
            <th className={`${cell} font-semibold`}>UOM</th>
            <th className={`${cell} text-right font-semibold`}>Rate</th>
            {anyDiscount && <th className={`${cell} text-right font-semibold`}>Disc %</th>}
            <th className={`${cell} text-right font-semibold`}>Taxable</th>
            <th className={`${cell} text-right font-semibold`}>GST %</th>
            <th className={`${cell} font-semibold`}>Delivery</th>
          </tr>
        </thead>
        <tbody>
          {po.lines.map((l, i) => (
            <tr key={l.id}>
              <td className={cell}>{i + 1}</td>
              <td className={cell}>
                <div className="font-medium text-slate-900">{l.item.code}</div>
                <div className="text-slate-600">{l.description || l.item.name}</div>
              </td>
              <td className={cell}>{l.item.hsnCode ?? "-"}</td>
              <td className={`${cell} text-right tabular-nums`}>{qtyText(l.qty)}</td>
              <td className={cell}>{l.item.uom?.code ?? "-"}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(l.rate)}</td>
              {anyDiscount && <td className={`${cell} text-right tabular-nums`}>{Number(l.discountPct) > 0 ? `${Number(l.discountPct)}%` : "-"}</td>}
              <td className={`${cell} text-right tabular-nums`}>{money(l.amount)}</td>
              <td className={`${cell} text-right tabular-nums`}>{Number(l.gstRate)}%</td>
              <td className={cell}>{fmtDate(l.deliveryDate ?? po.expectedDate)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* totals */}
      <div className="mt-4 flex justify-between gap-6">
        <div className="w-1/2 text-[11px] text-slate-700">
          <div className="rounded border border-slate-300 p-2">
            <div className="font-semibold">Amount in words</div>
            <div className="mt-0.5 italic">{rupeesInWords(Number(po.total))}</div>
          </div>
          {po.notes ? <div className="mt-3 leading-4"><b>Notes:</b> {po.notes}</div> : null}
          {po.amendmentNo > 0 && po.amendReason ? <div className="mt-2 leading-4"><b>Amendment {po.amendmentNo}:</b> {po.amendReason}</div> : null}
        </div>
        <div className="w-72 text-[12px]">
          {totals.map(([label, value]) => (
            <div key={label} className="flex justify-between border-b border-slate-200 py-1">
              <span>{label}</span><span className="tabular-nums">{value < 0 ? `-₹${money(-value)}` : `₹${money(value)}`}</span>
            </div>
          ))}
          <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>Total</span><span className="tabular-nums">₹{money(po.total)}</span></div>
        </div>
      </div>

      {po.terms ? (
        <div className="mt-5 text-[11px] leading-4 text-slate-700">
          <div className="font-semibold uppercase tracking-wide text-slate-500">Terms &amp; conditions</div>
          <div className="mt-1 whitespace-pre-line">{po.terms}</div>
        </div>
      ) : null}

      <div className="mt-14 flex items-end justify-between text-[11px]">
        <div className="text-slate-600">
          {nameOf(po.createdById) ? <div>Prepared by: {nameOf(po.createdById)}</div> : null}
          {nameOf(po.approvedById) ? <div>Approved by: {nameOf(po.approvedById)}{po.approvedAt ? ` · ${fmtDate(po.approvedAt)}` : ""}</div> : null}
          <div className="mt-1 text-slate-500">Please quote PO no. {po.number} on your invoice and delivery challan.</div>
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
