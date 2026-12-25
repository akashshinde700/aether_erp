import Link from "next/link";
import { notFound } from "next/navigation";
import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { rupeesInWords } from "@/lib/words";
import { requirePageAccess } from "@/lib/scoping";
import { stateLabel } from "@/lib/partyMaster";
import { PrintBar } from "../../../PrintBar";
import { purposeLabel, typeLabel } from "@/components/dc/meta";

export const dynamic = "force-dynamic";

const COPIES = {
  original: "ORIGINAL FOR CONSIGNEE",
  duplicate: "DUPLICATE FOR TRANSPORTER",
  triplicate: "TRIPLICATE FOR CONSIGNOR",
} as const;
type CopyKey = keyof typeof COPIES;

const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const r2 = (n: number) => Math.round(n * 100) / 100;
const cell = "border border-slate-400 px-1.5 py-1";

/** Tax is shown on the challan only when the movement is itself a supply (Rule 55(2)(g)). */
function isSupply(dc: { challanType: string; purpose: string }) {
  return dc.challanType === "NON_RETURNABLE" && (dc.purpose === "SUPPLY" || dc.purpose === "SAMPLE");
}

export default async function DeliveryChallanPrintPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePageAccess("delivery-challans");
  const { id } = await params;
  const sp = await searchParams;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [dc, company] = await Promise.all([
    prisma.deliveryChallan.findUnique({
      where: { id: recordId },
      include: { party: true, lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true } } } }, salesOrder: { select: { number: true } }, jobcard: { select: { number: true } }, invoice: { select: { number: true } } },
    }),
    prisma.company.findFirst(),
  ]);
  if (!dc) notFound();

  const rawCopy = Array.isArray(sp.copy) ? sp.copy[0] : sp.copy;
  const selected: CopyKey[] = rawCopy && rawCopy in COPIES ? [rawCopy as CopyKey] : (Object.keys(COPIES) as CopyKey[]);
  const supply = isSupply(dc);
  const consigneeState = dc.shipToStateCode ?? dc.party.stateCode ?? null;
  const interState = Boolean(company && consigneeState && consigneeState !== company.stateCode);
  const consigneeGstin = dc.party.shipSameAsBilling === false && dc.party.shipGstin ? dc.party.shipGstin : dc.party.gstin;
  const returnable = dc.challanType === "RETURNABLE";

  const lines = dc.lines.map((l) => {
    const value = Number(l.value);
    const rate = Number(l.gstRate);
    const tax = supply ? r2((value * rate) / 100) : 0;
    return { l, value, rate, tax, cgst: supply && !interState ? r2(tax / 2) : 0, sgst: supply && !interState ? r2(tax - r2(tax / 2)) : 0, igst: supply && interState ? tax : 0 };
  });
  const totals = lines.reduce((s, x) => ({
    qty: s.qty + Number(x.l.qty), value: s.value + x.value, cgst: s.cgst + x.cgst, sgst: s.sgst + x.sgst, igst: s.igst + x.igst,
  }), { qty: 0, value: 0, cgst: 0, sgst: 0, igst: 0 });
  const taxTotal = r2(totals.cgst + totals.sgst + totals.igst);
  const grand = r2(totals.value + taxTotal);

  const declaration = supply
    ? "Certified that the particulars given above are true and correct. A tax invoice for these goods will follow."
    : returnable
      ? `We declare that the goods described above are sent for ${purposeLabel(dc.purpose).toLowerCase()} on a returnable basis, are not sold, and remain our property.`
      : dc.purpose === "BRANCH_TRANSFER"
        ? "We declare that the goods described above are transferred between our own premises and are not sold."
        : "We declare that the goods described above are not sold and that the particulars given are true and correct.";

  const copyLink = (key: CopyKey | "all", label: string) => {
    const active = key === "all" ? selected.length > 1 : selected.length === 1 && selected[0] === key;
    return (
      <Link key={key} href={key === "all" ? `/delivery-challans/${dc.id}/print` : `/delivery-challans/${dc.id}/print?copy=${key}`}
        className={`rounded-md px-2.5 py-1 text-xs font-medium ring-1 ${active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"}`}>
        {label}
      </Link>
    );
  };

  return (
    <div style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <div className="px-8 pt-8 print:hidden">
        <PrintBar backHref={`/delivery-challans/${dc.id}`} />
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500">Copies:</span>
          {copyLink("all", "All three")}
          {copyLink("original", "Original")}
          {copyLink("duplicate", "Duplicate")}
          {copyLink("triplicate", "Triplicate")}
        </div>
        {dc.status === "DRAFT" && (
          <p className="mb-4 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
            This challan is still a draft — issue it before the goods move. Draft prints are marked “not valid”.
          </p>
        )}
      </div>

      {selected.map((copy, idx) => (
        <section key={copy} className={`relative bg-white p-8 print:p-0 ${idx < selected.length - 1 ? "mb-6 print:mb-0 dc-page-break" : ""}`}>
          {(dc.status === "DRAFT" || dc.status === "CANCELLED") && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden>
              <span className="-rotate-12 select-none text-7xl font-black uppercase tracking-widest text-rose-500/15">
                {dc.status === "DRAFT" ? "Draft — not valid" : "Cancelled"}
              </span>
            </div>
          )}

          <div className="mb-1 flex items-center justify-between text-[10px] font-semibold tracking-wider text-slate-500">
            <span>Rule 55 of the CGST Rules, 2017</span>
            <span className="rounded border border-slate-500 px-1.5 py-0.5 text-slate-700">{COPIES[copy]}</span>
          </div>

          {/* consignor + challan identity */}
          <div className="flex items-start justify-between border-b-2 border-slate-800 pb-3">
            <div>
              <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
              <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
                {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
                <br />
                <b>GSTIN:</b> {company?.gstin || "-"} · <b>State:</b> {stateLabel(company?.stateCode) || "-"}
                {company?.phone ? <> · {company.phone}</> : null}{company?.email ? <> · {company.email}</> : null}
              </div>
            </div>
            <div className="text-right">
              <div className="text-lg font-bold text-slate-900">DELIVERY CHALLAN</div>
              <div className="mt-1 text-[11px] leading-5 text-slate-700">
                <div><b>Challan No.:</b> {dc.number}</div>
                <div><b>Date:</b> {fmtDate(dc.date)}</div>
                <div><b>Type:</b> {typeLabel(dc.challanType)} · <b>Purpose:</b> {purposeLabel(dc.purpose)}</div>
                {returnable && dc.expectedReturnDate ? <div><b>Return by:</b> {fmtDate(dc.expectedReturnDate)}</div> : null}
              </div>
            </div>
          </div>

          {/* consignee / place of supply */}
          <div className="mt-3 grid grid-cols-2 gap-3">
            <div className="rounded border border-slate-300 p-2.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Consignee (ship to)</div>
              <div className="mt-1 text-sm font-semibold text-slate-900">{dc.shipToName || dc.party.name}</div>
              <div className="whitespace-pre-line text-[11px] leading-4 text-slate-600">{dc.shipToAddress || "-"}</div>
              <div className="mt-1 text-[11px] text-slate-700">
                <b>GSTIN/UIN:</b> {consigneeGstin || "Unregistered"} · <b>State:</b> {stateLabel(consigneeState) || "-"}
              </div>
              {(dc.shipToName && dc.shipToName !== dc.party.name) && (
                <div className="mt-1 text-[11px] text-slate-500">Party: {dc.party.name}</div>
              )}
            </div>
            <div className="rounded border border-slate-300 p-2.5 text-[11px] leading-5 text-slate-700">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Place of supply &amp; references</div>
              <div><b>Place of supply:</b> {stateLabel(consigneeState) || "-"}{interState ? " (inter-state)" : ""}</div>
              {dc.referenceNo && <div><b>Their ref.:</b> {dc.referenceNo}{dc.referenceDate ? ` dt. ${fmtDate(dc.referenceDate)}` : ""}</div>}
              {dc.salesOrder && <div><b>Sales order:</b> {dc.salesOrder.number}</div>}
              {dc.jobcard && <div><b>Jobcard:</b> {dc.jobcard.number}</div>}
              {dc.invoice && <div><b>{dc.status === "INVOICED" ? "Billed in invoice" : "Against invoice"}:</b> {dc.invoice.number}</div>}
            </div>
          </div>

          {/* transport */}
          <div className="mt-3 grid grid-cols-3 gap-x-4 gap-y-0.5 rounded border border-slate-300 p-2.5 text-[11px] text-slate-700">
            <div className="col-span-3 text-[10px] font-bold uppercase tracking-wider text-slate-500">Transport</div>
            <div><b>Mode:</b> {dc.transportMode ? dc.transportMode.replace(/_/g, " ").toLowerCase() : "-"}</div>
            <div><b>Transporter:</b> {dc.transporterName || "-"}</div>
            <div><b>Vehicle no.:</b> {dc.vehicleNo || "-"}</div>
            <div><b>LR / docket no.:</b> {dc.lrNo || "-"}</div>
            <div><b>E-way bill no.:</b> {dc.ewayBillNo || "-"}</div>
            <div><b>Driver:</b> {dc.driverName ? `${dc.driverName}${dc.driverPhone ? ` · ${dc.driverPhone}` : ""}` : "-"}</div>
          </div>

          {/* goods */}
          <table className="mt-3 w-full border-collapse text-[11px]">
            <thead>
              <tr className="bg-slate-100 text-left">
                <th className={`${cell} w-8 font-semibold`}>Sr.</th>
                <th className={`${cell} font-semibold`}>Description of goods</th>
                <th className={`${cell} font-semibold`}>HSN</th>
                <th className={`${cell} text-right font-semibold`}>Qty</th>
                <th className={`${cell} font-semibold`}>UOM</th>
                <th className={`${cell} text-right font-semibold`}>Rate</th>
                <th className={`${cell} text-right font-semibold`}>Taxable value</th>
                <th className={`${cell} text-right font-semibold`}>GST %</th>
                {supply && <th className={`${cell} text-right font-semibold`}>{interState ? "IGST" : "CGST + SGST"}</th>}
              </tr>
            </thead>
            <tbody>
              {lines.map(({ l, value, rate, tax }, i) => (
                <tr key={l.id} className="align-top">
                  <td className={cell}>{i + 1}</td>
                  <td className={cell}>
                    {l.description}
                    {l.item?.code ? <span className="text-slate-500"> ({l.item.code})</span> : null}
                    {l.remarks ? <div className="text-[10px] text-slate-500">{l.remarks}</div> : null}
                  </td>
                  <td className={cell}>{l.hsnCode || "-"}</td>
                  <td className={`${cell} text-right tabular-nums`}>{qtyFmt(l.qty)}</td>
                  <td className={cell}>{l.uom || "-"}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(l.rate)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{money(value)}</td>
                  <td className={`${cell} text-right tabular-nums`}>{rate}%</td>
                  {supply && <td className={`${cell} text-right tabular-nums`}>{money(tax)}</td>}
                </tr>
              ))}
              <tr className="bg-slate-50 font-semibold">
                <td className={cell} colSpan={3}>Total</td>
                <td className={`${cell} text-right tabular-nums`}>{qtyFmt(totals.qty)}</td>
                <td className={cell} colSpan={2} />
                <td className={`${cell} text-right tabular-nums`}>{money(totals.value)}</td>
                <td className={cell} />
                {supply && <td className={`${cell} text-right tabular-nums`}>{money(taxTotal)}</td>}
              </tr>
            </tbody>
          </table>

          <div className="mt-3 flex justify-between gap-6">
            <div className="w-3/5 space-y-2 text-[11px] text-slate-700">
              <div className="rounded border border-slate-300 p-2">
                <div className="font-semibold">{supply ? "Total value incl. tax (in words)" : "Approximate value of goods (in words)"}</div>
                <div className="mt-0.5 italic">{rupeesInWords(supply ? grand : totals.value)}</div>
              </div>
              {returnable && dc.expectedReturnDate && (
                <div className="rounded border-2 border-slate-700 p-2 font-semibold text-slate-900">
                  Goods sent on returnable basis — to be returned by {fmtDate(dc.expectedReturnDate)}.
                </div>
              )}
              {!supply && (
                <div className="text-[10px] text-slate-500">Not a supply — no tax is charged on this challan; values are for transport and record purposes only.</div>
              )}
            </div>
            <div className="w-56 text-[12px]">
              <div className="flex justify-between border-b border-slate-200 py-1"><span>Taxable value</span><span className="tabular-nums">₹{money(totals.value)}</span></div>
              {supply && totals.cgst > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>CGST</span><span className="tabular-nums">₹{money(totals.cgst)}</span></div>}
              {supply && totals.sgst > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>SGST</span><span className="tabular-nums">₹{money(totals.sgst)}</span></div>}
              {supply && totals.igst > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>IGST</span><span className="tabular-nums">₹{money(totals.igst)}</span></div>}
              <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>{supply ? "Total" : "Value"}</span><span className="tabular-nums">₹{money(supply ? grand : totals.value)}</span></div>
            </div>
          </div>

          {/* internal notes (incl. closing / cancellation notes) are deliberately not printed */}
          {dc.terms && (
            <div className="mt-3 whitespace-pre-line text-[10px] leading-4 text-slate-600"><b>Terms:</b> {dc.terms}</div>
          )}
          <div className="mt-3 text-[10px] leading-4 text-slate-600"><b>Declaration:</b> {declaration}</div>

          <div className="mt-12 flex items-end justify-between text-[11px]">
            <div className="text-center">
              <div className="mb-1 text-left text-[10px] text-slate-500">Received the above goods in good order and condition.</div>
              <div className="w-56 border-t border-slate-400 pt-1">Receiver&apos;s signature, name, date &amp; stamp</div>
            </div>
            <div className="text-center">
              <div className="mb-10">For <b>{company?.name ?? "the company"}</b></div>
              <div className="border-t border-slate-400 pt-1">Authorised signatory</div>
            </div>
          </div>
        </section>
      ))}

      <style>{`@media print { @page { size: A4; margin: 12mm } .dc-page-break { break-after: page; page-break-after: always; } }`}</style>
    </div>
  );
}
