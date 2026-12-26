import { notFound } from "next/navigation";
import { fmtDate } from "@/lib/format";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { PrintBar } from "../../../PrintBar";

export const dynamic = "force-dynamic";

const money = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyText = (n: unknown) => Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const STATUS_NOTE: Record<string, string> = {
  PENDING: "Received — pending quality check; nothing is in stock yet",
  REJECTED: "Rejected — goods returned to the supplier",
  CANCELLED: "Cancelled — this receipt was reversed",
};
const LOT_STATUS: Record<string, string> = {
  QUARANTINE: "quarantine", RELEASED: "released", ON_HOLD: "on hold", REJECTED: "rejected", CONSUMED: "consumed", EXPIRED: "expired",
};

/**
 * Round 6: material receipt note (A4) for a goods receipt. Company, supplier with GSTIN, GRN number and
 * date, the purchase order, the supplier's challan / invoice and the vehicle; per line the item with HSN
 * and UOM, received / accepted / rejected quantity (with the reject reason), rate, receiving store and
 * the batch and lots recorded against it; signature blocks for stores, quality and the receiver.
 */
export default async function GrnPrintPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("grn");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const [g, company] = await Promise.all([
    prisma.gRN.findUnique({
      where: { id: recordId },
      include: {
        party: true,
        po: { select: { number: true, date: true } },
        vendorWorkOrder: { select: { number: true } },
        project: { select: { code: true, name: true } },
        lines: {
          orderBy: { id: "asc" },
          include: {
            item: { select: { code: true, name: true, hsnCode: true, uom: { select: { code: true } } } },
            warehouse: { select: { code: true, name: true } },
            vendorWorkOrderLine: { select: { warehouse: { select: { code: true, name: true } } } },
            inventoryLots: { orderBy: { id: "asc" }, select: { id: true, lotNo: true, supplierLotNo: true, qtyReceived: true, status: true } },
          },
        },
      },
    }),
    prisma.company.findFirst({ orderBy: { id: "asc" } }),
  ]);
  if (!g) notFound();

  const p = g.party;
  const supplierAddress = [p.addressLine, p.addressLine2, p.city, p.pincode].filter(Boolean).join(", ");
  const companyAddress = [company?.addressLine, company?.city, company?.pincode].filter(Boolean).join(", ");
  const totals = g.lines.reduce(
    (s, l) => ({
      received: s.received + Number(l.qty),
      accepted: s.accepted + Number(l.qtyAccepted),
      rejected: s.rejected + Number(l.qtyRejected),
      value: s.value + Number(l.qtyAccepted) * Number(l.rate ?? 0),
    }),
    { received: 0, accepted: 0, rejected: 0, value: 0 },
  );
  const rejections = g.lines.filter((l) => Number(l.qtyRejected) > 0 && l.rejectReason);
  const note = STATUS_NOTE[g.status];
  const cell = "border border-slate-300 px-2 py-1.5";

  return (
    <div className="bg-white p-8 print:p-0" style={{ fontFamily: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif" }}>
      <PrintBar backHref={`/grn/${g.id}`} />

      <div className="flex items-start justify-between border-b-2 border-slate-800 pb-4">
        <div>
          <div className="text-xl font-bold uppercase tracking-wide text-slate-900">{company?.name ?? "Lastrivon ERP"}</div>
          <div className="mt-1 max-w-sm text-[11px] leading-4 text-slate-600">
            {companyAddress}
            {company?.gstin ? <div>GSTIN: {company.gstin}</div> : null}
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-slate-900">MATERIAL RECEIPT NOTE</div>
          <div className="mt-1 text-[11px] text-slate-600">
            <div><b>GRN No.:</b> {g.number}</div>
            <div><b>Date:</b> {fmtDate(g.date)}</div>
            {g.po ? <div><b>PO No.:</b> {g.po.number} dt. {fmtDate(g.po.date)}</div> : null}
            {g.vendorWorkOrder ? <div><b>Vendor work order:</b> {g.vendorWorkOrder.number}</div> : null}
            {g.project ? <div><b>Project:</b> {g.project.code}</div> : null}
          </div>
        </div>
      </div>

      {note && (
        <div className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-1.5 text-center text-[11px] font-semibold uppercase tracking-wide text-amber-800">
          {note}
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-4">
        <div className="rounded border border-slate-200 p-3">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Supplier</div>
          <div className="mt-1 text-sm font-semibold text-slate-900">{p.legalName || p.name}</div>
          <div className="text-[11px] leading-4 text-slate-600">
            {supplierAddress}
            {p.gstin ? <div>GSTIN: {p.gstin}</div> : <div>GSTIN: unregistered</div>}
          </div>
        </div>
        <div className="rounded border border-slate-200 p-3 text-[11px] leading-5 text-slate-700">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Receipt</div>
          <div><b>Supplier challan / invoice:</b> {g.supplierDocNo ? `${g.supplierDocNo}${g.supplierDocDate ? ` dt. ${fmtDate(g.supplierDocDate)}` : ""}` : "-"}</div>
          <div><b>Vehicle:</b> {g.vehicleNo ?? "-"}</div>
          {g.notes ? <div><b>Notes:</b> {g.notes}</div> : null}
        </div>
      </div>

      <table className="mt-5 w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className={`${cell} font-semibold`}>#</th>
            <th className={`${cell} font-semibold`}>Item</th>
            <th className={`${cell} font-semibold`}>HSN</th>
            <th className={`${cell} font-semibold`}>UOM</th>
            <th className={`${cell} text-right font-semibold`}>Received</th>
            <th className={`${cell} text-right font-semibold`}>Accepted</th>
            <th className={`${cell} text-right font-semibold`}>Rejected</th>
            <th className={`${cell} text-right font-semibold`}>Rate</th>
            <th className={`${cell} font-semibold`}>Store</th>
            <th className={`${cell} font-semibold`}>Batch / lots</th>
          </tr>
        </thead>
        <tbody>
          {g.lines.map((l, i) => {
            const store = l.warehouse ?? l.vendorWorkOrderLine?.warehouse ?? null;
            const batch = [l.batchNo, l.mfgDate ? `mfg ${fmtDate(l.mfgDate)}` : null, l.expiryDate ? `exp ${fmtDate(l.expiryDate)}` : null].filter(Boolean).join(" · ");
            return (
              <tr key={l.id}>
                <td className={cell}>{i + 1}</td>
                <td className={cell}>
                  <div className="font-medium text-slate-900">{l.item.code}</div>
                  <div className="text-slate-600">{l.item.name}</div>
                </td>
                <td className={cell}>{l.item.hsnCode ?? "-"}</td>
                <td className={cell}>{l.item.uom?.code ?? "-"}</td>
                <td className={`${cell} text-right tabular-nums`}>{qtyText(l.qty)}</td>
                <td className={`${cell} text-right tabular-nums`}>{qtyText(l.qtyAccepted)}</td>
                <td className={`${cell} text-right tabular-nums`}>{qtyText(l.qtyRejected)}</td>
                <td className={`${cell} text-right tabular-nums`}>{l.rate === null ? "-" : money(l.rate)}</td>
                <td className={cell}>{store ? `${store.code} · ${store.name}` : "-"}</td>
                <td className={cell}>
                  {batch ? <div>{batch}</div> : null}
                  {l.inventoryLots.map((lot) => (
                    <div key={lot.id} className="text-slate-600">
                      {lot.lotNo}{lot.supplierLotNo ? ` (supplier ${lot.supplierLotNo})` : ""} · {qtyText(lot.qtyReceived)} · {LOT_STATUS[lot.status] ?? lot.status}
                    </div>
                  ))}
                  {!batch && l.inventoryLots.length === 0 ? "-" : null}
                </td>
              </tr>
            );
          })}
          <tr className="bg-slate-50 font-semibold">
            <td className={cell} colSpan={4}>Total</td>
            <td className={`${cell} text-right tabular-nums`}>{qtyText(totals.received)}</td>
            <td className={`${cell} text-right tabular-nums`}>{qtyText(totals.accepted)}</td>
            <td className={`${cell} text-right tabular-nums`}>{qtyText(totals.rejected)}</td>
            <td className={`${cell} text-right tabular-nums`} colSpan={3}>
              {totals.value > 0 ? `Accepted value ₹${money(totals.value)} (before GST)` : ""}
            </td>
          </tr>
        </tbody>
      </table>

      {rejections.length > 0 && (
        <div className="mt-4 text-[11px] leading-4 text-slate-700">
          <div className="font-semibold uppercase tracking-wide text-slate-500">Rejection reasons</div>
          {rejections.map((l) => (
            <div key={l.id}>{l.item.code}: {qtyText(l.qtyRejected)} rejected — {l.rejectReason}</div>
          ))}
        </div>
      )}

      <div className="mt-16 grid grid-cols-3 gap-6 text-center text-[11px]">
        <div className="border-t border-slate-400 pt-1">Received by (stores)</div>
        <div className="border-t border-slate-400 pt-1">Inspected by (quality)</div>
        <div className="border-t border-slate-400 pt-1">For {company?.name ?? "the company"}</div>
      </div>

      <style>{`@media print { @page { size: A4; margin: 12mm } }`}</style>
    </div>
  );
}
