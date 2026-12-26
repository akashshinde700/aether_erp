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

/**
 * Round 6: debit note (A4) for a purchase return. Company and supplier with GSTIN, the return number and
 * date, the GRN and vendor bill it is raised against, the supplier credit note once processed, lines with
 * HSN, qty, UOM, rate, GST % and taxable value, the CGST / SGST / IGST split, the total in words and
 * the signatory. A draft or cancelled return prints with a banner.
 */
export default async function PurchaseReturnPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("purchase-returns");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [r, company] = await Promise.all([
    prisma.purchaseReturn.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        grn: { select: { number: true, date: true, supplierDocNo: true, supplierDocDate: true } },
        vendorBill: { select: { number: true, supplierInvoiceNo: true, supplierInvoiceDate: true } },
        creditDebitNotes: { select: { number: true } },
        lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true, name: true, hsnCode: true, uom: { select: { code: true } } } } } },
      },
    }),
    prisma.company.findFirst({ orderBy: { id: "asc" } }),
  ]);
  if (!r) notFound();

  const p = r.party;
  const supplierAddress = [p.addressLine, p.addressLine2, p.city, p.pincode].filter(Boolean).join(", ");
  const companyAddress = [company?.addressLine, company?.city, company?.pincode].filter(Boolean).join(", ");
  const intra = Number(r.igst) <= 0;
  const banner = r.status === "CANCELLED" ? "Cancelled — not valid as a debit note" : r.status === "DRAFT" ? "Draft — goods not yet returned" : null;
  const supplierInvoice = r.vendorBill
    ? `${r.vendorBill.supplierInvoiceNo ?? r.vendorBill.number}${r.vendorBill.supplierInvoiceDate ? ` dt. ${fmtDate(r.vendorBill.supplierInvoiceDate)}` : ""}`
    : r.grn.supplierDocNo
      ? `${r.grn.supplierDocNo}${r.grn.supplierDocDate ? ` dt. ${fmtDate(r.grn.supplierDocDate)}` : ""}`
      : null;
  const totals: [string, number][] = [
    ["Taxable value", Number(r.subtotal)],
    ...(intra
      ? [["CGST", Number(r.cgst)] as [string, number], ["SGST", Number(r.sgst)] as [string, number]]
      : [["IGST", Number(r.igst)] as [string, number]]),
  ];
  const cell = "border border-slate-300 px-2 py-1.5";

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/purchase-returns/${r.id}`} />

      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
            {companyAddress}
            {company?.gstin ? <div>GSTIN: {company.gstin}{company.pan ? <> · PAN: {company.pan}</> : null}</div> : company?.pan ? <div>PAN: {company.pan}</div> : null}
            {company?.stateCode ? <div>State: {stateText(company.stateCode)}</div> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">DEBIT NOTE</div>
          <div className="text-[11px] text-slate-500">Purchase return</div>
          <div className="mt-1 text-[11px] text-slate-600">
            <div><b>No.:</b> {r.number}</div>
            <div><b>Date:</b> {fmtDate(r.date)}</div>
            <div><b>Against GRN:</b> {r.grn.number} dt. {fmtDate(r.grn.date)}</div>
            {r.vendorBill ? <div><b>Vendor bill:</b> {r.vendorBill.number}</div> : null}
            {r.creditDebitNotes.length ? <div><b>Supplier note:</b> {r.creditDebitNotes.map((n) => n.number).join(", ")}</div> : null}
          </div>
        </div>
      </div>

      {banner && (
        <div className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-center text-[11px] font-semibold uppercase tracking-wide text-amber-800">
          {banner}
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-4">
        <div className="rounded border border-slate-200 p-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Supplier (debited)</div>
          <div className="mt-1 text-sm font-semibold text-slate-900">{p.legalName || p.name}</div>
          <div className="text-[11px] leading-4 text-slate-600">
            {supplierAddress}
            {p.gstin ? <div>GSTIN: {p.gstin}</div> : <div>GSTIN: unregistered</div>}
            {p.stateCode ? <div>State: {stateText(p.stateCode)}</div> : null}
          </div>
        </div>
        <div className="rounded border border-slate-200 p-3 text-[11px] leading-5 text-slate-700">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Reference</div>
          <div><b>Original invoice / challan:</b> {supplierInvoice ?? "-"}</div>
          <div><b>Tax:</b> {intra ? "CGST + SGST (intra-state)" : "IGST (inter-state)"}</div>
          {r.notes ? <div><b>Reason:</b> {r.notes}</div> : null}
        </div>
      </div>

      <table className="mt-5 w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className={`${cell} font-semibold`}>#</th>
            <th className={`${cell} font-semibold`}>Item</th>
            <th className={`${cell} font-semibold`}>HSN</th>
            <th className={`${cell} text-right font-semibold`}>Qty</th>
            <th className={`${cell} font-semibold`}>UOM</th>
            <th className={`${cell} text-right font-semibold`}>Rate</th>
            <th className={`${cell} text-right font-semibold`}>Taxable</th>
            <th className={`${cell} text-right font-semibold`}>GST %</th>
            <th className={`${cell} text-right font-semibold`}>GST</th>
          </tr>
        </thead>
        <tbody>
          {r.lines.map((l, i) => (
            <tr key={l.id}>
              <td className={cell}>{i + 1}</td>
              <td className={cell}>
                <div className="font-medium text-slate-900">{l.item.code}</div>
                <div className="text-slate-600">{l.item.name}</div>
              </td>
              <td className={cell}>{l.item.hsnCode ?? "-"}</td>
              <td className={`${cell} text-right tabular-nums`}>{qtyText(l.qty)}</td>
              <td className={cell}>{l.item.uom?.code ?? "-"}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(l.rate)}</td>
              <td className={`${cell} text-right tabular-nums`}>{money(l.amount)}</td>
              <td className={`${cell} text-right tabular-nums`}>{Number(l.gstRate)}%</td>
              <td className={`${cell} text-right tabular-nums`}>{money(Math.round(Number(l.amount) * Number(l.gstRate)) / 100)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-4 flex justify-between gap-6">
        <div className="w-1/2 text-[11px] text-slate-700">
          <div className="rounded border border-slate-300 p-2">
            <div className="font-semibold">Amount in words</div>
            <div className="mt-0.5 italic">{rupeesInWords(Number(r.total))}</div>
          </div>
          <div className="mt-3 leading-4 text-slate-500">
            Your account is debited with the amount shown for the goods returned. Please issue your credit note quoting {r.number}.
          </div>
        </div>
        <div className="w-72 text-[12px]">
          {totals.map(([label, value]) => (
            <div key={label} className="flex justify-between border-b border-slate-200 py-1">
              <span>{label}</span><span className="tabular-nums">₹{money(value)}</span>
            </div>
          ))}
          <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>Total</span><span className="tabular-nums">₹{money(r.total)}</span></div>
        </div>
      </div>

      <div className="mt-14 flex items-end justify-between text-[11px]">
        <div className="text-slate-500">Receiver&apos;s signature</div>
        <div className="text-center">
          <div className="mb-10">For <b>{company?.name ?? "the company"}</b></div>
          <div className="border-t border-slate-400 pt-1">Authorised signatory</div>
        </div>
      </div>

      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
