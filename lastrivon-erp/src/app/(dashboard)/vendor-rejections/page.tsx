import Link from "next/link";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { canOpen } from "@/lib/actionCenter";
import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { VENDOR_REJECTION_INCLUDE, toVendorRejection, vendorRejectionWhereForUser, type VendorRejectionView } from "@/server/api/vendorFlow";
import { VendorRejectionDispositionForm } from "@/components/VendorRejectionDispositionForm";
import { fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function VendorRejectionsPage() {
  const user = await requirePageAccess("vendor-rejections");
  const where = await vendorRejectionWhereForUser(user);
  const found = await prisma.vendorRejection.findMany({ where, include: VENDOR_REJECTION_INCLUDE, orderBy: { createdAt: "desc" } });
  const canDispose = can(user.role, "vendor-rejections", "write");
  const vendorMode = user.role === "VENDOR";
  // A supplier login reads vendor-safe rows (no GRN line internals or work-order routing), as on the API.
  const rows: VendorRejectionView[] = vendorMode ? found.map(toVendorRejection) : found;
  // Links only to pages the role can open (DH / OP have no GRN access, a vendor no internal pages).
  const docLink = (href: string, text: string) => canOpen(user.role, href) ? <Link className="text-indigo-700 hover:underline" href={href}>{text}</Link> : text;
  const open = rows.filter((row) => row.status !== "RESOLVED");
  return <div className="space-y-5">
    <PageHeader title="Vendor Rejections" subtitle={`${open.length} open · rejected quantity is quarantined in history, never available stock`} />
    <div className="grid gap-4 sm:grid-cols-3">
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><div className="text-2xl font-bold">{open.length}</div><div className="text-xs text-slate-500">Open rejections</div></div>
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><div className="text-2xl font-bold">{fmtQty(open.reduce((sum, row) => sum + Number(row.qty) - Number(row.qtyResolved), 0))}</div><div className="text-xs text-slate-500">Unresolved quantity</div></div>
      <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><div className="text-2xl font-bold">{rows.reduce((sum, row) => sum + row.dispositions.length, 0)}</div><div className="text-xs text-slate-500">Recorded dispositions</div></div>
    </div>
    {rows.length === 0 && <div className="rounded-xl bg-white px-4 py-10 text-center text-sm text-slate-400 shadow-sm ring-1 ring-slate-200">No vendor rejections in your scope.</div>}
    {rows.map((rejection) => {
      const remaining = Math.max(0, Math.round((Number(rejection.qty) - Number(rejection.qtyResolved)) * 1000) / 1000);
      const workOrder = rejection.workOrderLine.workOrder;
      return <article key={rejection.id} className="space-y-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-slate-900">{rejection.number}</span><Badge status={rejection.status} /><span className="text-sm text-slate-600">{rejection.party.name} · {rejection.item.code} · {rejection.item.name}</span><span className="ml-auto text-sm">Rejected <strong>{fmtQty(Number(rejection.qty))}</strong> · unresolved <strong className="text-rose-700">{fmtQty(remaining)}</strong></span></div>
        <p className="text-xs text-slate-500">GRN {docLink(`/grn/${rejection.grnLine.grn.id}`, rejection.grnLine.grn.number)} · VWO {docLink(`/vendor-work-orders/${workOrder.id}`, workOrder.number)} · {fmtDate(rejection.createdAt)}{!vendorMode && <> · {rejection.warehouse?.code ?? "No warehouse stock posted"}</>}</p>
        <p className="rounded bg-rose-50 px-3 py-2 text-xs text-rose-700">Reason: {rejection.reason}</p>
        {!!rejection.dispositions.length && <div className="space-y-1 text-xs text-slate-600">{rejection.dispositions.map((item) => <div key={item.id} className="rounded bg-slate-50 px-2 py-1"><strong>{item.type}</strong> · {fmtQty(Number(item.qty))} · {item.reason} · {fmtDate(item.createdAt)}{item.deliveryChallan ? ` · Challan ${item.deliveryChallan.number}` : ""}{item.reworkWorkOrder ? <> · Rework {docLink(`/vendor-work-orders/${item.reworkWorkOrder.id}`, item.reworkWorkOrder.number)} ({item.reworkWorkOrder.status})</> : ""}</div>)}</div>}
        <VendorRejectionDispositionForm rejectionId={rejection.id} number={rejection.number} remaining={remaining} readOnly={!canDispose} />
      </article>;
    })}
  </div>;
}
