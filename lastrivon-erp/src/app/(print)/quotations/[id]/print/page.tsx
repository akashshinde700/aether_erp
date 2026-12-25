import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { PrintBar } from "../../../PrintBar";
import { rupeesInWords } from "@/lib/words";
import { requirePageAccess } from "@/lib/scoping";
import { quotationDaysLeft, quotationDisplayStatus, quotationRootNumber, revisionLabel } from "@/server/api/salesFlow";

export const dynamic = "force-dynamic";

export default async function QuotationPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("quotations");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [q, company] = await Promise.all([
    prisma.quotation.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        lines: { include: { item: true }, orderBy: { id: "asc" } },
        salesperson: { select: { name: true, email: true } },
        supersedes: { select: { number: true, date: true } },
        supersededBy: { select: { number: true } },
      },
    }),
    prisma.company.findFirst(),
  ]);
  if (!q) notFound();
  const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rev = revisionLabel(q.revisionNo);
  const display = quotationDisplayStatus(q);
  const daysLeft = display === "EXPIRED" ? null : quotationDaysLeft(q.validTill);
  // A stale or unsent copy must not be mistaken for the live offer.
  const banner = q.status === "SUPERSEDED"
    ? `Superseded${q.supersededBy ? ` by ${q.supersededBy.number}` : ""} — not valid for acceptance`
    : display === "EXPIRED"
      ? `Validity expired on ${fmtDate(q.validTill)} — ask for a revised offer`
      : q.status === "DRAFT"
        ? "Draft — not yet sent to the customer"
        : q.status === "REJECTED"
          ? "Rejected by the customer"
          : null;
  const bank = company && (company.bankName || company.bankAccountNo || company.upiId)
    ? [
      company.bankName ? ["Bank", company.bankName] : null,
      company.bankAccountNo ? ["A/c no.", company.bankAccountNo] : null,
      company.bankIfsc ? ["IFSC", company.bankIfsc] : null,
      company.bankBranch ? ["Branch", company.bankBranch] : null,
      company.upiId ? ["UPI", company.upiId] : null,
    ].filter((r): r is string[] => r !== null)
    : [];
  const anyIgst = Number(q.igst) > 0;

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/quotations/${q.id}`} />

      {banner && (
        <div className="mb-3 rounded border border-rose-300 bg-rose-50 px-3 py-1.5 text-center text-[11px] font-semibold uppercase tracking-wide text-rose-700">
          {banner}
        </div>
      )}

      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-xs text-[11px] leading-4 text-slate-600">
            {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
          </div>
          <div className="text-[11px] leading-4 text-slate-600">
            {company?.gstin ? <>GSTIN: {company.gstin}</> : null}
            {company?.phone ? <> · {company.phone}</> : null}
            {company?.email ? <> · {company.email}</> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">
            QUOTATION{rev ? <span className="ml-2 rounded bg-slate-800 px-1.5 py-0.5 align-middle text-[11px] font-semibold text-white">{rev}</span> : null}
          </div>
          <div className="mt-1 text-[11px] text-slate-600">
            <div><b>No.:</b> {q.number}</div>
            {rev ? <div><b>Revision of:</b> {quotationRootNumber(q)}{q.supersedes ? ` (replaces ${q.supersedes.number} of ${fmtDate(q.supersedes.date)})` : ""}</div> : null}
            <div><b>Date:</b> {fmtDate(q.date)}</div>
            {q.validTill ? (
              <div>
                <b>Valid till:</b> {fmtDate(q.validTill)}
                {daysLeft !== null && daysLeft >= 0 && q.status !== "CONVERTED" ? ` (${daysLeft === 0 ? "last day" : `${daysLeft} day${daysLeft === 1 ? "" : "s"}`})` : ""}
              </div>
            ) : null}
            {q.customerRef ? <div><b>Your ref.:</b> {q.customerRef}</div> : null}
            {q.salesperson ? <div><b>Contact:</b> {q.salesperson.name}</div> : null}
          </div>
        </div>
      </div>

      <div className="mt-4 rounded border border-slate-200 p-3">
        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Quotation for</div>
        <div className="mt-1 text-sm font-semibold text-slate-900">{q.party.name}</div>
        <div className="text-[11px] leading-4 text-slate-600">
          {q.party.addressLine}{q.party.city ? `, ${q.party.city}` : ""} {q.party.pincode ?? ""}
          {q.party.gstin ? <> · GSTIN: {q.party.gstin}</> : null}
        </div>
      </div>

      <table className="mt-5 w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">#</th>
            <th className="border border-slate-300 px-2 py-1.5 font-semibold">Description</th>
            <th className="border border-slate-300 px-2 py-1.5 text-right font-semibold">Qty</th>
            <th className="border border-slate-300 px-2 py-1.5 text-right font-semibold">Rate</th>
            <th className="border border-slate-300 px-2 py-1.5 text-right font-semibold">{anyIgst ? "IGST %" : "GST %"}</th>
            <th className="border border-slate-300 px-2 py-1.5 text-right font-semibold">Amount</th>
          </tr>
        </thead>
        <tbody>
          {q.lines.map((l, i) => (
            <tr key={l.id}>
              <td className="border border-slate-300 px-2 py-1.5">{i + 1}</td>
              <td className="border border-slate-300 px-2 py-1.5">
                {l.description || l.item?.name || "-"}
                {l.item?.hsnCode ? <span className="text-slate-500"> · HSN {l.item.hsnCode}</span> : null}
              </td>
              <td className="border border-slate-300 px-2 py-1.5 text-right tabular-nums">{money(l.qty)}</td>
              <td className="border border-slate-300 px-2 py-1.5 text-right tabular-nums">{money(l.rate)}</td>
              <td className="border border-slate-300 px-2 py-1.5 text-right tabular-nums">{Number(l.gstRate).toLocaleString("en-IN")}%</td>
              <td className="border border-slate-300 px-2 py-1.5 text-right tabular-nums">{money(l.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-4 flex justify-between gap-6">
        <div className="w-1/2 text-[11px]">
          <div className="rounded border border-slate-300 p-2">
            <div className="font-semibold">Amount in words</div>
            <div className="mt-0.5 italic">{rupeesInWords(Number(q.total))}</div>
          </div>
          {bank.length > 0 && (
            <div className="mt-3 rounded border border-slate-300 p-2">
              <div className="font-semibold">Bank details for advance / payment</div>
              <table className="mt-1 text-[11px]">
                <tbody>
                  {bank.map(([k, v]) => (
                    <tr key={k}><td className="pr-3 text-slate-500">{k}</td><td className="font-medium text-slate-800">{v}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="mt-3 text-[10px] leading-4 text-slate-500">
            Terms: prices exclusive of GST where applicable · validity as stated above · taxes extra at actuals.
            Payment: 50% advance, balance on dispatch unless agreed otherwise.
            {q.notes ? <><br />{q.notes}</> : null}
          </div>
        </div>
        <div className="w-64 text-[12px]">
          <div className="flex justify-between border-b border-slate-200 py-1"><span>Subtotal</span><span className="tabular-nums">₹{money(q.subtotal)}</span></div>
          {Number(q.discount) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>Discount</span><span className="tabular-nums">₹{money(q.discount)}</span></div>}
          {Number(q.cgst) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>CGST</span><span className="tabular-nums">₹{money(q.cgst)}</span></div>}
          {Number(q.sgst) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>SGST</span><span className="tabular-nums">₹{money(q.sgst)}</span></div>}
          {Number(q.igst) > 0 && <div className="flex justify-between border-b border-slate-200 py-1"><span>IGST</span><span className="tabular-nums">₹{money(q.igst)}</span></div>}
          <div className="flex justify-between border-y-2 border-slate-800 py-1 text-sm font-bold"><span>Total</span><span className="tabular-nums">₹{money(q.total)}</span></div>
        </div>
      </div>

      <div className="mt-16 flex justify-between text-[11px]">
        <div className="text-slate-500">
          We look forward to your confirmation{q.validTill ? ` by ${fmtDate(q.validTill)}` : ""}.
          {rev ? <div className="mt-1">This {rev.toLowerCase()} replaces all earlier versions of {quotationRootNumber(q)}.</div> : null}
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
