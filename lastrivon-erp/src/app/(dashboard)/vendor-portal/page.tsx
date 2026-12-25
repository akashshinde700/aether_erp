import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import {
  VENDOR_REJECTION_INCLUDE, VWO_INCLUDE, toVendorRejection, toVendorWorkOrder, vendorRejectionWhereForUser, vendorWorkOrderWhereForUser,
} from "@/server/api/vendorFlow";
import { VendorWorkOrderCard } from "@/components/VendorWorkOrderCard";
import { fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function VendorPortalPage() {
  const user = await requirePageAccess("vendor-portal");
  // Both scopes re-read the active vendor user + party; a token partyId alone is insufficient.
  const [orderWhere, rejectionWhere] = await Promise.all([vendorWorkOrderWhereForUser(user), vendorRejectionWhereForUser(user)]);
  // Vendor-safe rows only (no department / assignment routing / GRN line internals), as on the portal API.
  const [orders, rejections] = await Promise.all([
    prisma.vendorWorkOrder.findMany({ where: orderWhere, include: VWO_INCLUDE, orderBy: { updatedAt: "desc" } }).then((rows) => rows.map(toVendorWorkOrder)),
    prisma.vendorRejection.findMany({ where: rejectionWhere, include: VENDOR_REJECTION_INCLUDE, orderBy: { createdAt: "desc" } }).then((rows) => rows.map(toVendorRejection)),
  ]);
  return <div className="space-y-5">
    <PageHeader title="Vendor Portal" subtitle={`${user.name} · work orders, deliveries and rejection status restricted to your supplier party`} />
    <div className="rounded-lg bg-indigo-50 px-4 py-3 text-sm text-indigo-800">You can submit return delivery challans for material and work. Only the quantity accepted by company QC enters stock; GRN acceptance, stock issues and rejection dispositions are decided by the company.</div>
    {orders.length === 0 && <div className="rounded-xl bg-white px-4 py-10 text-center text-sm text-slate-400 shadow-sm ring-1 ring-slate-200">No work orders are assigned to your supplier party.</div>}
    {orders.map((order) => <VendorWorkOrderCard key={order.id} order={order} mode="vendor" role={user.role} />)}
    <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">My rejection status (read only)</div>
      <div className="divide-y divide-slate-100">{rejections.length === 0 && <p className="px-4 py-6 text-sm text-slate-400">No rejections on deliveries for your party.</p>}{rejections.map((rejection) => {
        const remaining = Math.max(0, Number(rejection.qty) - Number(rejection.qtyResolved));
        return <div key={rejection.id} className="space-y-2 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-slate-800">{rejection.number}</span><Badge status={rejection.status} /><span>{rejection.item.code} · {rejection.item.name}</span><span className="ml-auto">Rejected {fmtQty(Number(rejection.qty))} · unresolved {fmtQty(remaining)}</span></div>
          <p className="text-slate-500">GRN {rejection.grnLine.grn.number} · {fmtDate(rejection.createdAt)} · Reason: {rejection.reason}</p>
          {!!rejection.dispositions.length && <p className="text-slate-500">Company disposition: {rejection.dispositions.map((item) => `${item.type} ${fmtQty(Number(item.qty))}${item.reworkWorkOrder ? ` (${item.reworkWorkOrder.number})` : ""}${item.deliveryChallan ? ` (${item.deliveryChallan.number})` : ""}`).join(", ")}</p>}
        </div>;
      })}</div>
    </section>
  </div>;
}
