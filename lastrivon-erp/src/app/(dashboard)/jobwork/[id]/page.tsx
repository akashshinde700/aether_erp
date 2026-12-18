import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { fmtDate, fmtQty, fmtMoney } from "@/lib/format";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { SimpleAttachmentPanel } from "@/components/SimpleAttachmentPanel";
import { JobworkReceiveForm } from "./JobworkReceiveForm";
import { jobworkPendingQty } from "@/lib/jobworkQuantities";

export const dynamic = "force-dynamic";

export default async function JobworkDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("jobwork");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const j = await prisma.jobworkChallan.findUnique({
    where: { id: recordId },
    include: {
      party: true,
      warehouse: true,
      lines: { include: { item: true } },
    },
  });
  if (!j) notFound();
  const attachments = await prisma.attachment.findMany({
    where: { refType: "JOBWORK", refId: j.id },
    orderBy: { createdAt: "desc" },
    select: { id: true, filename: true, mimeType: true, size: true, category: true, refType: true, refId: true, uploadedById: true, createdAt: true },
  });
  const notes = await prisma.creditDebitNote.findMany({
    where: { refType: "JOBWORK", refId: j.id },
    orderBy: { id: "desc" },
  });
  const canTrack = can(user.role, "jobwork", "read");
  const canReceive = can(user.role, "jobwork", "write") && !j.vendorWorkOrderId && (j.status === "ISSUED" || j.status === "PARTIAL_RECEIVED");

  const lineStats = j.lines.map((l) => {
    const sent = Number(l.qtySent), used = Number(l.qtyUsed), good = Number(l.qtyReceived);
    const rejected = Number(l.qtyRejected), returned = Number(l.qtyReturned);
    return { l, sent, used, good, rejected, returned, pending: jobworkPendingQty(l) };
  });
  const totalPending = lineStats.reduce((s, x) => s + Math.max(0, x.pending), 0);
  const overdueDays = j.expectedReturnDate
    ? Math.floor((new Date().getTime() - new Date(j.expectedReturnDate).getTime()) / 86400000) : 0;
  const isLate = totalPending > 0.001 && overdueDays > 3;

  return (
    <div className="space-y-5">
      <PageHeader title={`Jobwork Challan ${j.number}`} subtitle={`Supplier: ${j.party.name} · ${j.vendorWorkOrderId ? "VWO-linked: receive through vendor delivery + GRN only" : "legacy challan: good quantity alone enters available stock"}`}
        actions={undefined} />
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={j.status} /> },
          { label: "Issued", value: fmtDate(j.date) },
          { label: "Store", value: j.warehouse?.name ?? "Main Store" },
          { label: "Expected back", value: fmtDate(j.expectedReturnDate) },
          { label: "Drawing ref", value: j.drawingRef ?? "-" },
          { label: "GSTIN", value: j.party.gstin ?? "-" },
          { label: "MSEB no.", value: j.party.msebNo ?? "-" },
          { label: "Pending return total", value: <span className={totalPending > 0 ? "font-bold text-amber-600" : "font-bold text-emerald-600"}>{fmtQty(Math.max(0, totalPending))}</span> },
        ]} />
        {isLate && (
          <p className="mt-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">
            Return is {overdueDays - 3} day(s) past the 3-day grace after the expected return date — reminders fire weekly until the balance comes back.
          </p>
        )}
        {j.notes && <p className="mt-3 text-sm text-slate-500">{j.notes}</p>}
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Vendor balance — sent / used / back</div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2 text-left">Item</th>
                <th className="px-3 py-2 text-right">Sent</th>
                <th className="px-3 py-2 text-right">Used at vendor</th>
                <th className="px-3 py-2 text-right">Good back</th>
                <th className="px-3 py-2 text-right">Rejected</th>
                <th className="px-3 py-2 text-right">Rejected returned (subset; quarantine)</th>
                <th className="px-3 py-2 text-left">Rejected location</th>
                <th className="px-3 py-2 text-right">Pending return</th>
                <th className="px-3 py-2 text-right">Rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {lineStats.map(({ l, sent, used, good, rejected, returned, pending }) => (
                <tr key={l.id}>
                  <td className="px-3 py-2"><span className="font-medium text-slate-800">{l.item.code}</span>
                    <span className="block text-xs text-slate-400">{l.item.name}</span></td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(sent)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(used)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-emerald-700">{fmtQty(good)}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-rose-700">{fmtQty(rejected)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(returned)}</td>
                  <td className="px-3 py-2 text-sm">{l.rejectLocation ?? "-"}</td>
                  <td className={`px-3 py-2 text-right font-medium tabular-nums ${pending > 0 ? "text-amber-600" : "text-slate-500"}`}>{fmtQty(Math.max(0, pending))}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{l.rate ? fmtMoney(Number(l.rate)) : "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-t border-slate-100 px-4 py-3 text-[11px] text-slate-500">
          Pending = sent − used − good − total rejected. Rejected returned is a subset of rejected and stays in quarantine; it never creates available stock. Example: 100 sent, 60 used, 30 good, 4 rejected → 6 unaccounted.
        </p>
      </div>

      {canReceive && (
        <JobworkReceiveForm
          challanId={j.id}
          canReceive={canReceive}
          lines={lineStats.map(({ l, sent, used, good, rejected, returned }) => ({
            id: l.id, itemCode: l.item.code, itemName: l.item.name,
            qtySent: sent, qtyUsed: used, qtyReceived: good, qtyRejected: rejected, qtyReturned: returned,
            rate: l.rate ? Number(l.rate) : null, rejectLocation: l.rejectLocation,
          }))} />
      )}

      {notes.length > 0 && (
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Credit / debit notes from this challan</div>
          <LineTable
            columns={[{ label: "Note" }, { label: "Kind" }, { label: "Qty" }, { label: "Amount" }, { label: "Reason" }]}
            rows={notes.map((n) => ({
              key: n.id,
              cells: [n.number, n.kind, fmtQty(Number(n.qty)), fmtMoney(Number(n.amount)), n.reason ?? "-"],
            }))} />
        </div>
      )}

      {canTrack && (
        <SimpleAttachmentPanel
          refType="JOBWORK" refId={j.id} attachments={attachments}
          heading="Vendor calculation sheets & drawings"
          uploadLabel="Upload calculation"
          emptyText="No vendor calculation or drawing uploaded for this challan yet."
          canUpload={can(user.role, "jobwork", "write")} />
      )}
    </div>
  );
}
