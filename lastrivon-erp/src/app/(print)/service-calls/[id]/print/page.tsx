import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { rupeesInWords } from "@/lib/words";
import { PrintBar } from "../../../PrintBar";
import { callSourceLabel, callStatusLabel, callTypeLabel, contractTypeLabel, fmtHours, istClock } from "@/components/service/meta";
import { loadServiceCall, serviceCallView } from "@/server/api/serviceCalls";

export const dynamic = "force-dynamic";

/** Service report: call details, visits and work done, spares, resolution, charges and the customer sign-off block. */
export default async function ServiceReportPrintPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("service-calls");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [call, company] = await Promise.all([
    loadServiceCall(recordId),
    prisma.company.findFirst({ select: { name: true, addressLine: true, city: true, pincode: true, gstin: true, phone: true, email: true } }),
  ]);
  if (!call) notFound();
  const v = serviceCallView(call, user);
  const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cover = v.contract
    ? `${v.contract.number} · ${contractTypeLabel(v.contract.contractType)} · until ${fmtDate(v.contract.end)}`
    : v.underWarranty ? `Under warranty${v.serial?.warrantyUntil ? ` until ${fmtDate(v.serial.warrantyUntil)}` : ""}` : "Not covered — chargeable";
  const box = "rounded border border-slate-300 p-3";
  const label = "text-[10px] font-bold uppercase tracking-wider text-slate-500";

  return (
    <div className="bg-white p-8 text-slate-800 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/service-calls/${v.id}`} />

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
          <div className="text-lg font-bold text-slate-900">SERVICE REPORT</div>
          <div className="mt-1 text-[11px] leading-4 text-slate-600">
            <div><b>Call No.:</b> {v.number}</div>
            <div><b>Logged:</b> {fmtDateTime(v.openedAt)}</div>
            <div><b>Status:</b> {callStatusLabel(v.status)} · <b>Priority:</b> {v.priority.toLowerCase()}</div>
            {v.slaDueAt && <div><b>SLA due:</b> {fmtDateTime(v.slaDueAt)}</div>}
          </div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4 text-[11px] leading-4">
        <div className={box}>
          <div className={label}>Customer / site</div>
          <div className="mt-1 text-sm font-semibold text-slate-900">{v.party.name}</div>
          {v.siteAddress && <div className="whitespace-pre-line text-slate-600">{v.siteAddress}</div>}
          <div className="mt-1 text-slate-600">
            {v.contactName ? <>Contact: {v.contactName}</> : null}{v.contactPhone ? <> · {v.contactPhone}</> : null}
            {v.party.gstin ? <div>GSTIN: {v.party.gstin}</div> : null}
          </div>
        </div>
        <div className={box}>
          <div className={label}>Equipment and cover</div>
          <div className="mt-1 text-slate-800"><b>Product:</b> {v.item ? `${v.item.code} · ${v.item.name}` : "-"}</div>
          <div className="text-slate-800"><b>Serial No.:</b> {v.serialNo ?? "-"}</div>
          <div className="text-slate-800"><b>Cover:</b> {cover}</div>
          <div className="text-slate-800"><b>Call type:</b> {callTypeLabel(v.callType)} · <b>Received by:</b> {callSourceLabel(v.source)}</div>
          <div className="text-slate-800"><b>Engineer:</b> {v.assignedTo?.name ?? "-"}</div>
        </div>
      </div>

      <div className={`mt-3 ${box} text-[11px] leading-5`}>
        <div className={label}>Complaint reported</div>
        <div className="mt-1 whitespace-pre-line text-slate-800">{v.issue}</div>
      </div>

      <div className="mt-4">
        <div className={label}>Visits and work done</div>
        <table className="mt-1 w-full border-collapse text-[11px]">
          <thead>
            <tr className="bg-slate-100 text-left">
              <th className="border border-slate-300 px-2 py-1">Date</th>
              <th className="border border-slate-300 px-2 py-1">Engineer</th>
              <th className="border border-slate-300 px-2 py-1">Time</th>
              <th className="border border-slate-300 px-2 py-1 text-right">Hours</th>
              <th className="border border-slate-300 px-2 py-1">Work done / next action</th>
            </tr>
          </thead>
          <tbody>
            {v.visits.length === 0 ? (
              <tr><td colSpan={5} className="border border-slate-300 px-2 py-3 text-center text-slate-500">No visits recorded</td></tr>
            ) : v.visits.map((x) => (
              <tr key={x.id} className="align-top">
                <td className="whitespace-nowrap border border-slate-300 px-2 py-1">{fmtDate(x.visitDate)}</td>
                <td className="border border-slate-300 px-2 py-1">{x.engineer}</td>
                <td className="whitespace-nowrap border border-slate-300 px-2 py-1">{x.startTime && x.endTime ? `${istClock(x.startTime)}–${istClock(x.endTime)}` : "-"}</td>
                <td className="border border-slate-300 px-2 py-1 text-right">{x.hours ?? "-"}</td>
                <td className="border border-slate-300 px-2 py-1">
                  <div className="whitespace-pre-line">{x.workDone}</div>
                  {x.nextAction && <div className="text-slate-500">Next: {x.nextAction}</div>}
                </td>
              </tr>
            ))}
          </tbody>
          {v.visits.length > 0 && (
            <tfoot><tr><td colSpan={3} className="border border-slate-300 px-2 py-1 font-semibold">Total time on site</td><td className="border border-slate-300 px-2 py-1 text-right font-semibold">{v.totals.hours}</td><td className="border border-slate-300" /></tr></tfoot>
          )}
        </table>
      </div>

      <div className="mt-4">
        <div className={label}>Spare parts</div>
        <table className="mt-1 w-full border-collapse text-[11px]">
          <thead>
            <tr className="bg-slate-100 text-left">
              <th className="border border-slate-300 px-2 py-1">#</th>
              <th className="border border-slate-300 px-2 py-1">Item</th>
              <th className="border border-slate-300 px-2 py-1 text-right">Qty</th>
              <th className="border border-slate-300 px-2 py-1 text-right">Rate</th>
              <th className="border border-slate-300 px-2 py-1 text-right">Amount</th>
              <th className="border border-slate-300 px-2 py-1">Billing</th>
            </tr>
          </thead>
          <tbody>
            {v.spares.length === 0 ? (
              <tr><td colSpan={6} className="border border-slate-300 px-2 py-3 text-center text-slate-500">No spares used</td></tr>
            ) : v.spares.map((s, i) => (
              <tr key={s.id}>
                <td className="border border-slate-300 px-2 py-1">{i + 1}</td>
                <td className="border border-slate-300 px-2 py-1">{s.itemCode} · {s.itemName}</td>
                <td className="whitespace-nowrap border border-slate-300 px-2 py-1 text-right">{fmtQty(s.qty)} {s.uom}</td>
                <td className="border border-slate-300 px-2 py-1 text-right">{money(s.rate)}</td>
                <td className="border border-slate-300 px-2 py-1 text-right">{s.isChargeable ? money(s.amount) : "-"}</td>
                <td className="border border-slate-300 px-2 py-1">{s.isChargeable ? "Chargeable" : "No charge"}{s.issuedAt ? "" : " (not issued)"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-4 grid grid-cols-3 gap-4 text-[11px] leading-5">
        <div className={`col-span-2 ${box}`}>
          <div className={label}>Resolution</div>
          <div className="mt-1 whitespace-pre-line text-slate-800">{v.resolution ?? "Not resolved yet"}</div>
          {v.rootCause && <div className="mt-1 text-slate-700"><b>Root cause:</b> {v.rootCause}</div>}
          {v.resolvedAt && <div className="mt-1 text-slate-600">Resolved {fmtDateTime(v.resolvedAt)}{v.resolutionHours !== null ? ` · ${fmtHours(v.resolutionHours)} after logging` : ""}</div>}
        </div>
        <div className={box}>
          <div className={label}>Charges (before GST)</div>
          <div className="mt-1 flex justify-between"><span>Service charge</span><span>{v.isChargeable ? money(v.totals.billing.labour) : "No charge"}</span></div>
          <div className="flex justify-between"><span>Spares</span><span>{money(v.totals.billing.spares)}</span></div>
          <div className="mt-1 flex justify-between border-t border-slate-300 pt-1 font-semibold"><span>Total</span><span>₹ {money(v.totals.billing.total)}</span></div>
          {v.totals.billing.total > 0 && <div className="mt-0.5 italic text-slate-500">{rupeesInWords(v.totals.billing.total)}</div>}
          <div className="mt-1 text-slate-500">{v.invoice && v.invoice.status !== "CANCELLED" ? `Billed on ${v.invoice.number}` : v.totals.billing.total > 0 ? "GST invoice to follow" : ""}</div>
        </div>
      </div>

      <div className="mt-5 grid grid-cols-2 gap-4 text-[11px]">
        <div className="rounded border border-slate-400 p-3">
          <div className={label}>Customer sign-off</div>
          <p className="mt-1 text-slate-600">The work described above was carried out to our satisfaction.</p>
          <div className="mt-3 grid grid-cols-[5rem_1fr] gap-y-3">
            <span>Name</span><span className="border-b border-slate-400">{v.customerSignOffName ?? ""}&nbsp;</span>
            <span>Signature</span><span className="h-8 border-b border-slate-400" />
            <span>Date</span><span className="border-b border-slate-400">{v.closedAt ? fmtDate(v.closedAt) : ""}&nbsp;</span>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <span>Rating</span>
            {[1, 2, 3, 4, 5].map((n) => (
              <span key={n} className={`grid h-5 w-5 place-items-center border border-slate-400 text-[10px] ${v.rating === n ? "bg-slate-800 font-bold text-white" : ""}`}>{n}</span>
            ))}
            <span className="text-slate-500">(5 = excellent)</span>
          </div>
          <div className="mt-3">Feedback</div>
          <div className="mt-1 min-h-[2.5rem] border-b border-slate-400">{v.feedback ?? ""}</div>
        </div>
        <div className="flex flex-col justify-between rounded border border-slate-400 p-3">
          <div>
            <div className={label}>Service engineer</div>
            <div className="mt-1 text-slate-800">{v.assignedTo?.name ?? ""}</div>
          </div>
          <div className="mt-10 border-t border-slate-400 pt-1 text-slate-600">Engineer&apos;s signature</div>
          <div className="mt-8 border-t border-slate-400 pt-1 text-right text-slate-600">For {company?.name ?? "the company"} — authorised signatory</div>
        </div>
      </div>

      <p className="mt-4 text-[10px] text-slate-500">
        This report records the service visit(s) and parts used on call {v.number}. Chargeable services and spares are billed on a separate GST tax invoice; spares listed here were issued from our stores and are not dispatched again.
      </p>
      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
