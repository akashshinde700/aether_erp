import Link from "next/link";
import { notFound } from "next/navigation";
import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { stateLabel } from "@/lib/partyMaster";
import { PrintBar } from "../../../PrintBar";
import { consigneeLines } from "@/lib/salesPrint";

export const dynamic = "force-dynamic";

// Round 3 · B9a dispatchFulfilment: printable dispatch challan (party, sales order, customer PO,
// vehicle, e-way bill, lines with the inspection split, signatures).

const COPIES = {
  original: "ORIGINAL FOR CONSIGNEE",
  duplicate: "DUPLICATE FOR TRANSPORTER",
  triplicate: "TRIPLICATE FOR CONSIGNOR",
} as const;
type CopyKey = keyof typeof COPIES;

const qtyFmt = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const cell = "border border-slate-400 px-1.5 py-1";

export default async function DispatchChallanPrintPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePageAccess("dispatch");
  const { id } = await params;
  const sp = await searchParams;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [dc, company] = await Promise.all([
    prisma.dispatchChallan.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        shipToAddress: true,
        warehouse: { select: { code: true, name: true } },
        salesOrder: { select: { number: true, date: true, customerPoNo: true, customerPoDate: true } },
        transaction: { select: { number: true } },
        jobcard: { select: { number: true } },
        lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true, name: true, hsnCode: true, uom: { select: { code: true } } } }, warehouse: { select: { code: true } } } },
      },
    }),
    prisma.company.findFirst(),
  ]);
  if (!dc) notFound();
  const invoice = dc.invoiceId ? await prisma.salesInvoice.findUnique({ where: { id: dc.invoiceId }, select: { number: true, date: true } }) : null;

  const rawCopy = Array.isArray(sp.copy) ? sp.copy[0] : sp.copy;
  const selected: CopyKey[] = rawCopy && rawCopy in COPIES ? [rawCopy as CopyKey] : (Object.keys(COPIES) as CopyKey[]);
  const inspected = dc.lines.some((l) => l.acceptedQty !== null || Number(l.rejectedQty) > 0);
  // Round 6: the challan's ship-to address, else the party's ship-to / billing fields.
  const consignee = consigneeLines(dc.party, dc.shipToAddress);
  const totalQty = dc.lines.reduce((s, l) => s + Number(l.qty), 0);

  const copyLink = (key: CopyKey | "all", label: string) => {
    const active = key === "all" ? selected.length > 1 : selected.length === 1 && selected[0] === key;
    return (
      <Link key={key} href={key === "all" ? `/dispatch/${dc.id}/print` : `/dispatch/${dc.id}/print?copy=${key}`}
        className={`rounded-md px-2.5 py-1 text-xs font-medium ring-1 ${active ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"}`}>
        {label}
      </Link>
    );
  };

  return (
    <div style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <div className="px-8 pt-8 print:hidden">
        <PrintBar backHref={`/dispatch/${dc.id}`} />
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500">Copies:</span>
          {copyLink("all", "All three")}
          {copyLink("original", "Original")}
          {copyLink("duplicate", "Duplicate")}
          {copyLink("triplicate", "Triplicate")}
        </div>
        {dc.status === "DRAFT" && (
          <p className="mb-4 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
            This challan is still a draft — dispatch it before the goods move. Draft prints are marked “not valid”.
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

          <div className="mb-1 flex items-center justify-end text-[10px] font-semibold tracking-wider text-slate-500">
            <span className="rounded border border-slate-500 px-1.5 py-0.5 text-slate-700">{COPIES[copy]}</span>
          </div>

          <div className="flex items-start justify-between border-b-2 border-slate-800 pb-3">
            <div>
              <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
              <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
                {company?.addressLine}{company?.city ? `, ${company.city}` : ""} {company?.pincode}
                <br />
                <b>GSTIN:</b> {company?.gstin || "-"} · <b>State:</b> {stateLabel(company?.stateCode) || "-"}
              </div>
            </div>
            <div className="text-right">
              <div className="text-lg font-bold text-slate-900">DISPATCH CHALLAN</div>
              <div className="mt-1 text-[11px] leading-5 text-slate-700">
                <div><b>Challan No.:</b> {dc.number}</div>
                <div><b>Date:</b> {fmtDate(dc.date)}</div>
                {dc.warehouse ? <div><b>From:</b> {dc.warehouse.code} · {dc.warehouse.name}</div> : null}
              </div>
            </div>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-4 text-[11px] leading-5 text-slate-700">
            <div className="rounded border border-slate-300 p-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Consignee (deliver to)</div>
              <div className="text-sm font-semibold text-slate-900">{consignee.name}</div>
              {consignee.lines.map((l, i) => <div key={i}>{l}</div>)}
              <div><b>GSTIN:</b> {consignee.gstin || "-"} · <b>State:</b> {stateLabel(consignee.stateCode) || "-"}</div>
              {consignee.contact ? <div>{consignee.contact}</div> : null}
              {consignee.source !== "BILLING" ? <div className="text-[10px] text-slate-500">Bill to: {dc.party.name}{dc.party.gstin ? ` · ${dc.party.gstin}` : ""}</div> : null}
            </div>
            <div className="rounded border border-slate-300 p-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Order &amp; transport</div>
              <div><b>Sales order:</b> {dc.salesOrder ? `${dc.salesOrder.number} · ${fmtDate(dc.salesOrder.date)}` : "-"}</div>
              <div><b>Customer PO:</b> {dc.salesOrder?.customerPoNo ? `${dc.salesOrder.customerPoNo}${dc.salesOrder.customerPoDate ? ` · ${fmtDate(dc.salesOrder.customerPoDate)}` : ""}` : "-"}</div>
              <div><b>Invoice:</b> {invoice ? `${invoice.number} · ${fmtDate(invoice.date)}` : "-"}</div>
              {dc.transaction ? <div><b>Jobwork:</b> {dc.transaction.number}{dc.jobcard ? ` · ${dc.jobcard.number}` : ""}</div> : null}
              <div><b>Transporter:</b> {dc.transporterName || "-"}</div>
              <div><b>LR no.:</b> {dc.lrNo || "-"}{dc.lrDate ? ` · ${fmtDate(dc.lrDate)}` : ""}</div>
              <div><b>Vehicle:</b> {dc.vehicleNo || "-"} · <b>Driver:</b> {dc.driverName || "-"}{dc.driverPhone ? ` (${dc.driverPhone})` : ""}</div>
              <div><b>E-way bill no.:</b> {dc.ewayBillNo || "-"}</div>
            </div>
          </div>

          <table className="mt-3 w-full border-collapse text-[11px]">
            <thead className="bg-slate-100">
              <tr>
                <th className={`${cell} w-8 text-left`}>#</th>
                <th className={`${cell} text-left`}>Item</th>
                <th className={`${cell} text-left`}>HSN</th>
                <th className={`${cell} text-left`}>Store</th>
                <th className={`${cell} text-right`}>Qty</th>
                <th className={`${cell} text-left`}>Unit</th>
                {inspected && <th className={`${cell} text-right`}>Accepted</th>}
                {inspected && <th className={`${cell} text-right`}>Rejected</th>}
              </tr>
            </thead>
            <tbody>
              {dc.lines.map((l, i) => (
                <tr key={l.id}>
                  <td className={cell}>{i + 1}</td>
                  <td className={cell}><b>{l.item.code}</b> · {l.item.name}{l.rejectionNotes ? <div className="text-[10px] text-slate-500">Inspection: {l.rejectionNotes}</div> : null}</td>
                  <td className={cell}>{l.item.hsnCode ?? "-"}</td>
                  <td className={cell}>{l.warehouse?.code ?? dc.warehouse?.code ?? "default"}</td>
                  <td className={`${cell} text-right tabular-nums`}>{qtyFmt(l.qty)}</td>
                  <td className={cell}>{l.item.uom?.code ?? ""}</td>
                  {inspected && <td className={`${cell} text-right tabular-nums`}>{l.acceptedQty === null ? "-" : qtyFmt(l.acceptedQty)}</td>}
                  {inspected && <td className={`${cell} text-right tabular-nums`}>{qtyFmt(l.rejectedQty)}</td>}
                </tr>
              ))}
              <tr className="font-semibold">
                <td className={cell} colSpan={4}>Total</td>
                <td className={`${cell} text-right tabular-nums`}>{qtyFmt(totalQty)}</td>
                <td className={cell} colSpan={inspected ? 3 : 1} />
              </tr>
            </tbody>
          </table>

          {dc.inspectedAt ? (
            <div className="mt-2 text-[10px] text-slate-600">Inspected before dispatch on {fmtDate(dc.inspectedAt)}; only accepted goods are shipped.</div>
          ) : null}

          <div className="mt-12 flex items-end justify-between text-[11px]">
            <div className="text-center">
              <div className="mb-1 text-left text-[10px] text-slate-500">Received the above goods in good order and condition.</div>
              <div className="w-56 border-t border-slate-400 pt-1">Receiver&apos;s signature, name, date &amp; stamp</div>
            </div>
            <div className="text-center">
              <div className="w-48 border-t border-slate-400 pt-1">Driver / transporter</div>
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
