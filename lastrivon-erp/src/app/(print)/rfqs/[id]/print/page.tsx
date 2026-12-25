import { notFound } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { PrintBar } from "../../../PrintBar";
import { inr } from "@/lib/rfq";
import { comparisonOf, loadRfq, type LoadedRfq } from "@/server/api/rfqs";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
type Company = { name: string; gstin: string; addressLine: string | null; city: string | null; pincode: string | null; email: string | null; phone: string | null } | null;

function Letterhead({ company, title, rfq }: { company: Company; title: string; rfq: LoadedRfq }) {
  return (
    <div className="flex items-start justify-between border-b-2 border-slate-800 pb-3">
      <div>
        <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
        <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
          {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
          {company?.gstin ? <div>GSTIN: {company.gstin}</div> : null}
          {(company?.phone || company?.email) && <div>{[company?.phone, company?.email].filter(Boolean).join(" · ")}</div>}
        </div>
      </div>
      <div className="text-right">
        <div className="text-lg font-bold text-slate-900">{title}</div>
        <div className="mt-1 text-[11px] text-slate-600">
          <div><b>RFQ No.:</b> {rfq.number}</div>
          <div><b>Date:</b> {fmtDate(rfq.date)}</div>
          {rfq.dueDate && <div><b>Quote by:</b> {fmtDate(rfq.dueDate)}</div>}
          {rfq.requisition && <div><b>Our ref.:</b> {rfq.requisition.number}</div>}
        </div>
      </div>
    </div>
  );
}

/** RFQ letter for one supplier (with blank columns for the supplier to fill in), or the comparative statement. */
export default async function RfqPrintPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePageAccess("rfqs");
  const { id: raw } = await params;
  const sp = await searchParams;
  const id = posInt(raw);
  if (!id) notFound();
  const [rfq, company] = await Promise.all([loadRfq(id), prisma.company.findFirst()]);
  if (!rfq) notFound();
  const cell = "border border-slate-300 px-2 py-1.5";

  if (first(sp.view) === "comparison") {
    const cmp = comparisonOf(rfq);
    return (
      <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
        <PrintBar backHref={`/rfqs/${rfq.id}/compare`} />
        <Letterhead company={company} title="COMPARATIVE STATEMENT" rfq={rfq} />
        <p className="mt-3 text-[11px] text-slate-600">
          Landed cost per unit = quoted rate less discount plus a share of freight and other charges (by line value), excluding GST.
          L1 = lowest, L2 = second lowest. Expired or rejected quotes are not ranked. Judged on {cmp.asOf}.
        </p>
        {cmp.quotes.length === 0 ? <p className="mt-6 text-sm text-slate-500">No quotes recorded.</p> : (
          <table className="mt-3 w-full border-collapse text-[10px]">
            <thead>
              <tr className="bg-slate-100 text-left">
                <th className={cell}>#</th>
                <th className={cell}>Item / description</th>
                <th className={`${cell} text-right`}>Qty</th>
                {cmp.quotes.map((q) => (
                  <th key={q.quoteId} className={cell}>
                    {q.partyName}
                    <div className="font-normal text-slate-500">{q.number}{q.expired ? " · expired" : ""}{q.rejected ? " · rejected" : ""}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {cmp.rows.map((row) => (
                <tr key={row.line.id} className="align-top">
                  <td className={cell}>{row.lineNo}</td>
                  <td className={cell}>{row.line.itemCode ? <b>{row.line.itemCode} </b> : null}{row.line.description}</td>
                  <td className={`${cell} text-right tabular-nums`}>{row.line.qty} {row.line.uom ?? ""}</td>
                  {row.offers.map((o, i) => (
                    <td key={cmp.quotes[i].quoteId} className={`${cell} tabular-nums ${o?.tag === "L1" ? "bg-emerald-50" : o?.tag === "L2" ? "bg-amber-50" : ""}`}>
                      {o ? (
                        <>
                          <div>{inr(o.rate)}{o.discountPct ? ` −${o.discountPct}%` : ""} {o.tag && <b>[{o.tag}]</b>} {o.awarded && <b>★ awarded</b>}</div>
                          <div>landed {inr(o.landedUnit)} · total {inr(o.lineTotal)}</div>
                          <div className="text-slate-500">{o.leadTimeDays !== null ? `${o.leadTimeDays} d` : ""}{o.moq !== null ? ` · MOQ ${o.moq}` : ""}{o.make ? ` · ${o.make}` : ""}</div>
                        </>
                      ) : <span className="text-slate-400">not quoted</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            <tfoot>
              {([
                ["Material value", (q) => inr(q.subtotal)],
                ["Freight + other charges", (q) => inr(q.charges)],
                ["Landed total (excl. GST)", (q) => inr(q.landedTotal)],
                ["GST (input credit)", (q) => inr(q.taxAmount)],
                ["Total incl. GST", (q) => inr(q.totalInclGst)],
                ["Delivery", (q) => (q.leadDays !== null ? `${q.leadDays} days` : "—")],
                ["Valid until", (q) => q.validUntil ?? "—"],
                ["Payment terms", (q) => rfq.quotes.find((x) => x.id === q.quoteId)?.paymentTerms ?? "—"],
                ["Lines quoted / L1", (q) => `${q.quotedLines} of ${cmp.rows.length} / ${q.l1Lines}`],
              ] as [string, (q: (typeof cmp.quotes)[number]) => string][]).map(([label, render]) => (
                <tr key={label} className="bg-slate-50">
                  <th colSpan={3} className={`${cell} text-left`}>{label}</th>
                  {cmp.quotes.map((q) => <td key={q.quoteId} className={`${cell} tabular-nums ${label.startsWith("Landed") && q.quoteId === cmp.lowestQuoteId ? "font-bold" : ""}`}>{render(q)}</td>)}
                </tr>
              ))}
            </tfoot>
          </table>
        )}
        {rfq.awardReason && <p className="mt-3 text-[11px]"><b>Award note:</b> {rfq.awardReason}</p>}
        <div className="mt-14 grid grid-cols-3 gap-8 text-center text-[11px]">
          <div className="border-t border-slate-400 pt-1">Prepared by</div>
          <div className="border-t border-slate-400 pt-1">Checked by</div>
          <div className="border-t border-slate-400 pt-1">Approved by</div>
        </div>
        <style>{`@media print { @page { size: A4 landscape; margin: 10mm } }`}</style>
      </div>
    );
  }

  const supplierId = posInt(first(sp.supplierId));
  const letters = supplierId
    ? rfq.suppliers.filter((s) => s.partyId === supplierId)
    : rfq.suppliers.filter((s) => s.status !== "DECLINED");
  if (supplierId && !letters.length) notFound();

  return (
    <div style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <div className="bg-white px-8 pt-8 print:hidden"><PrintBar backHref={`/rfqs/${rfq.id}`} /></div>
      {letters.length === 0 && (
        <div className="bg-white p-8 text-sm text-slate-500">No suppliers on this RFQ yet — add suppliers to print their RFQ letters.</div>
      )}
      {letters.map((s, idx) => (
        <section key={s.id} className="bg-white p-8 print:p-0" style={idx < letters.length - 1 ? { breakAfter: "page" } : undefined}>
          <Letterhead company={company} title="REQUEST FOR QUOTATION" rfq={rfq} />
          <div className="mt-4 rounded border border-slate-200 p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">To</div>
            <div className="mt-1 text-sm font-semibold text-slate-900">{s.party.name}</div>
            <div className="text-[11px] leading-4 text-slate-600">
              {s.party.addressLine}{s.party.city ? `, ${s.party.city}` : ""} {s.party.pincode ?? ""}
              {s.party.gstin ? <> · GSTIN: {s.party.gstin}</> : null}
            </div>
            {(s.party.contactPerson || s.contactEmail || s.party.email || s.party.mobile || s.party.phone) && (
              <div className="text-[11px] text-slate-600">
                Kind attn.: {[s.party.contactPerson, s.contactEmail ?? s.party.email, s.party.mobile ?? s.party.phone].filter(Boolean).join(" · ")}
              </div>
            )}
          </div>

          <p className="mt-4 text-[12px] leading-5 text-slate-700">
            Dear Sir / Madam,<br />
            Please quote your best rates and terms for the items below{rfq.dueDate ? <> so that your quotation reaches us by <b>{fmtDate(rfq.dueDate)}</b></> : null}.
            Kindly quote our RFQ number <b>{rfq.number}</b> on your quotation.
          </p>

          <table className="mt-4 w-full border-collapse text-[11px]">
            <thead>
              <tr className="bg-slate-100 text-left">
                <th className={cell}>#</th>
                <th className={cell}>Item / description &amp; specification</th>
                <th className={`${cell} text-right`}>Qty</th>
                <th className={cell}>UOM</th>
                <th className={cell}>Required by</th>
                <th className={`${cell} w-20`}>Rate (₹)</th>
                <th className={`${cell} w-14`}>Disc. %</th>
                <th className={`${cell} w-14`}>GST %</th>
                <th className={`${cell} w-16`}>Delivery (days)</th>
                <th className={`${cell} w-24`}>Remarks / make</th>
              </tr>
            </thead>
            <tbody>
              {rfq.lines.map((l, i) => (
                <tr key={l.id} className="align-top">
                  <td className={cell}>{i + 1}</td>
                  <td className={cell}>
                    {l.item ? <b>{l.item.code} </b> : null}{l.description}
                    {l.item?.hsnCode ? <span className="text-slate-500"> · HSN {l.item.hsnCode}</span> : null}
                    {l.specs && <div className="text-slate-500">{l.specs}</div>}
                  </td>
                  <td className={`${cell} text-right tabular-nums`}>{Number(l.qty)}</td>
                  <td className={cell}>{l.uom ?? ""}</td>
                  <td className={cell}>{l.requiredBy ? fmtDate(l.requiredBy) : ""}</td>
                  <td className={cell} />
                  <td className={cell} />
                  <td className={cell} />
                  <td className={cell} />
                  <td className={cell} />
                </tr>
              ))}
            </tbody>
          </table>

          <div className="mt-3 grid grid-cols-2 gap-3 text-[11px]">
            <div className="rounded border border-slate-300 p-2">
              <div className="font-semibold">Please also state</div>
              <div className="mt-1 space-y-1 text-slate-600">
                <div>Freight / packing: ______________________</div>
                <div>Payment terms: _________________________</div>
                <div>Validity of quotation: _________________</div>
                <div>Warranty / test certificate: ___________</div>
              </div>
            </div>
            <div className="rounded border border-slate-300 p-2">
              <div className="font-semibold">Terms</div>
              <div className="mt-1 whitespace-pre-wrap leading-4 text-slate-600">{rfq.terms || "Rates exclusive of GST; mention GST rate, freight, delivery period, payment terms and validity."}</div>
            </div>
          </div>

          <div className="mt-14 flex justify-between text-[11px]">
            <div className="text-slate-500">This is a request for quotation, not a purchase order.</div>
            <div className="text-center">
              <div className="mb-10">For <b>{company?.name ?? "the company"}</b></div>
              <div className="border-t border-slate-400 pt-1">Purchase department</div>
            </div>
          </div>
        </section>
      ))}
      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
