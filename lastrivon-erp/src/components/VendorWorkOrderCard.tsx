import Link from "next/link";
import { Badge } from "./ui";
import { fmtDate, fmtQty } from "@/lib/format";
import { VendorWorkOrderActions, type VendorWarehouse } from "./VendorWorkOrderActions";

type Numeric = number | string | { toString: () => string };
export type VendorOrderRecord = {
  id: number;
  number: string;
  date: string | Date;
  status: string;
  instructions: string | null;
  expectedReturnDate: string | Date | null;
  drawingRef: string | null;
  party: { name: string };
  jobcard: { id: number; number: string } | null;
  department: { name: string } | null;
  parentWorkOrder: { id: number; number: string } | null;
  lines: {
    id: number; description: string; qtyOrdered: Numeric; qtySent: Numeric; qtyReceived: Numeric; qtyRejected: Numeric; warehouseId: number | null;
    item: { code: string; name: string } | null;
    warehouse: { code: string; name: string } | null;
  }[];
  deliveries: {
    id: number; number: string; direction: string; status: string; createdAt: string | Date;
    lines: { workOrderLineId: number; qty: Numeric }[];
    grn: { id: number; number: string; status: string } | null;
  }[];
  jobworkChallans: { id: number; number: string; status: string; lines: { vendorWorkOrderLineId: number | null; qtyUsed: Numeric }[] }[];
};

/** Shared read-only order detail; mutation controls vary by internal/vendor mode. */
export function VendorWorkOrderCard({ order, mode, warehouses = [] }: { order: VendorOrderRecord; mode: "internal" | "vendor"; warehouses?: VendorWarehouse[] }) {
  const internal = mode === "internal";
  const delivered = new Map<number, number>();
  for (const delivery of order.deliveries) {
    if (delivery.direction !== "FROM_VENDOR" || delivery.status === "CANCELLED") continue;
    for (const line of delivery.lines) delivered.set(line.workOrderLineId, (delivered.get(line.workOrderLineId) ?? 0) + Number(line.qty));
  }
  const used = new Map<number, number>();
  for (const challan of order.jobworkChallans) for (const line of challan.lines) {
    if (line.vendorWorkOrderLineId) used.set(line.vendorWorkOrderLineId, (used.get(line.vendorWorkOrderLineId) ?? 0) + Number(line.qtyUsed));
  }
  const actionLines = order.lines.map((line) => ({
    id: line.id, itemCode: line.item?.code ?? "ITEM", description: line.description,
    qtyOrdered: Number(line.qtyOrdered), qtySent: Number(line.qtySent), qtyReceived: Number(line.qtyReceived), qtyRejected: Number(line.qtyRejected),
    qtyDelivered: delivered.get(line.id) ?? 0, qtyUsed: used.get(line.id) ?? 0, warehouseId: line.warehouseId,
  }));
  const title = <span className="font-semibold text-slate-900">{order.number}</span>;
  return (
    <article className="space-y-4 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-52 flex-1">
          <div className="flex flex-wrap items-center gap-2">{internal ? <Link href={`/vendor-work-orders/${order.id}`} className="text-indigo-700 hover:underline">{title}</Link> : title}<Badge status={order.status} /></div>
          <p className="mt-1 text-sm text-slate-600">{order.party.name}{order.jobcard ? ` · ${order.jobcard.number}` : ""}{order.department ? ` · ${order.department.name}` : ""}</p>
          <p className="mt-1 text-xs text-slate-400">Date {fmtDate(order.date)} · Expected return {fmtDate(order.expectedReturnDate)}{order.drawingRef ? ` · Drawing ${order.drawingRef}` : ""}</p>
          {order.parentWorkOrder && <p className="mt-1 text-xs text-indigo-600">Rework of {internal ? <Link className="hover:underline" href={`/vendor-work-orders/${order.parentWorkOrder.id}`}>{order.parentWorkOrder.number}</Link> : order.parentWorkOrder.number}</p>}
          {order.instructions && <p className="mt-2 text-xs text-slate-600">{order.instructions}</p>}
        </div>
      </div>
      <div className="overflow-x-auto rounded-lg ring-1 ring-slate-100">
        <table className="w-full min-w-[850px] text-left text-xs">
          <thead className="bg-slate-50 text-slate-500"><tr><th className="px-3 py-2">Item / description</th><th className="px-3 py-2">Ordered</th><th className="px-3 py-2">Sent</th><th className="px-3 py-2">Return delivered</th><th className="px-3 py-2">Accepted</th><th className="px-3 py-2">Rejected</th><th className="px-3 py-2">Fixed warehouse</th></tr></thead>
          <tbody className="divide-y divide-slate-100">{order.lines.map((line) => <tr key={line.id}>
            <td className="px-3 py-2"><span className="font-medium text-slate-800">{line.item?.code ?? "—"} · {line.description}</span>{line.item && <span className="block text-slate-400">{line.item.name}</span>}</td>
            <td className="px-3 py-2">{fmtQty(Number(line.qtyOrdered))}</td><td className="px-3 py-2">{fmtQty(Number(line.qtySent))}</td><td className="px-3 py-2">{fmtQty(delivered.get(line.id) ?? 0)}</td>
            <td className="px-3 py-2 text-emerald-700">{fmtQty(Number(line.qtyReceived))}</td><td className="px-3 py-2 text-rose-700">{fmtQty(Number(line.qtyRejected))}</td><td className="px-3 py-2">{line.warehouse?.code ?? "Set on first issue"}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="text-[11px] text-slate-500">Accepted quantity alone enters available stock after company GRN. Rejected quantity remains traceable for REWORK / RETURN / SCRAP and is never posted as available stock.</p>
      {!!order.deliveries.length && <div className="space-y-1 text-xs text-slate-500"><div className="font-semibold text-slate-700">Delivery challans</div>{order.deliveries.map((delivery) => <div key={delivery.id} className="flex flex-wrap gap-2 rounded bg-slate-50 px-2 py-1"><span>{delivery.number}</span><Badge status={delivery.status} /><span>{delivery.direction}</span><span>{fmtDate(delivery.createdAt)}</span>{delivery.grn && (internal ? <Link href={`/grn/${delivery.grn.id}`} className="font-medium text-indigo-700 hover:underline">{delivery.grn.number} · {delivery.grn.status}</Link> : <span>GRN {delivery.grn.number} · {delivery.grn.status}</span>)}</div>)}</div>}
      {!!order.jobworkChallans.length && internal && <div className="flex flex-wrap gap-2 text-xs">{order.jobworkChallans.map((challan) => <Link key={challan.id} href={`/jobwork/${challan.id}`} className="rounded bg-indigo-50 px-2 py-1 text-indigo-700 hover:underline">{challan.number} · {challan.status}</Link>)}</div>}
      <VendorWorkOrderActions mode={mode} workOrderId={order.id} status={order.status} lines={actionLines} warehouses={warehouses} />
    </article>
  );
}
