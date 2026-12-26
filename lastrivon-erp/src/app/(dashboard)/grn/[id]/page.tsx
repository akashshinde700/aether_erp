import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import Link from "next/link";
import { PageHeader, Badge, Card, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtQty, fmtDate, fmtDateTime, fmtMoney } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { openableHrefs } from "@/lib/openableLinks";
import { DocLink } from "@/components/DocLink";
import { can } from "@/lib/permissions";
import { isManager } from "@/lib/auth";
import { GrnAcceptanceForm } from "@/components/GrnAcceptanceForm";
import { GrnLotsSection } from "@/components/lots/GrnLotsSection";
import { grnQcStatus } from "@/lib/qcGate";
import { GRN_LINE_QC_LABELS, GRN_LINE_QC_TONE } from "@/lib/qcGate/meta";
import { grnLineBilling } from "@/server/api/apMatch";
import { BILLING_STATE_LABELS, billingState } from "@/lib/vendorBill";
import { ReasonPostButton } from "./ReasonPostButton";
import { grnBillingView, grnLineQcView } from "./_grnView";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";
const GRN_STEPS = [{ key: "PENDING", label: "Received (pending QC)" }, { key: "ACCEPTED", label: "Accepted into stock" }];
const GRN_TERMINAL: Record<string, string> = { REJECTED: "Rejected", CANCELLED: "Cancelled" };

export default async function GrnDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("grn");
  const canWrite = can(user.role, "grn", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const g = await prisma.gRN.findUnique({
    where: { id: recordId },
    include: {
      party: true, po: true, vendorWorkOrder: { select: { id: true, number: true } }, vendorDeliveryChallan: { select: { id: true, number: true } },
      project: { select: { id: true, code: true, name: true } },
      purchaseReturns: { select: { id: true, number: true, status: true }, orderBy: { id: "asc" } },
      lines: {
        include: {
          item: true,
          warehouse: { select: { code: true, name: true } },
          vendorWorkOrderLine: { include: { warehouse: true } },
        },
        orderBy: { id: "asc" },
      },
    },
  });
  if (!g) notFound();

  const canBillRead = can(user.role, "vendor-bills");
  const [qc, billing, bills, cancelledBy] = await Promise.all([
    grnQcStatus(g.id, prisma),
    grnLineBilling(prisma, g.lines.map((l) => l.id)),
    prisma.vendorBill.findMany({
      where: { OR: [{ grnId: g.id }, { lines: { some: { grnLine: { grnId: g.id } } } }] },
      orderBy: { id: "asc" },
      select: { id: true, number: true, status: true, total: true, grnId: true },
    }),
    g.cancelledById ? prisma.user.findUnique({ where: { id: g.cancelledById }, select: { name: true } }) : Promise.resolve(null),
  ]);
  const qcByLine = new Map((qc?.lines ?? []).map((l) => [l.lineId, l]));
  // Inward QC checks link only inside the viewer's quality row scope; purchase returns only for their module.
  const qcIds = [...new Set((qc?.lines ?? []).flatMap((l) => [l.decided?.id, l.pending?.id]).filter((x): x is number => typeof x === "number"))];
  const linkable = await openableHrefs(user, [
    ...qcIds.map((qcId) => `/quality/${qcId}`),
    ...g.purchaseReturns.map((r) => `/purchase-returns/${r.id}`),
  ]);
  const liveBills = bills.filter((b) => b.status !== "CANCELLED");
  const billableQty = g.status === "ACCEPTED"
    ? g.lines.reduce((s, l) => s + (billing.get(l.id)?.billable ?? 0), 0)
    : 0;
  const billingView = grnBillingView({
    status: g.status,
    vendorWorkOrder: Boolean(g.vendorWorkOrderId),
    billableQty,
    headerBills: bills.filter((b) => b.grnId === g.id),
    canWriteBills: can(user.role, "vendor-bills", "write"),
  });
  const canCreateBill = billingView.canCreateBill;
  const canReject = canWrite && g.status === "PENDING" && !g.vendorWorkOrderId;
  const canStartInspection = g.status === "PENDING" && can(user.role, "quality", "write");
  const qcWaiting = (qc?.lines ?? []).filter((l) => l.state === "MISSING" || l.state === "PENDING" || l.state === "UNDER_INSPECTION").length;

  // Cancel (reversal) of an accepted receipt: Admin / Manager with a reason. The blockers below mirror
  // POST /grn/:id/cancel (which re-checks all of them) so the button can say why it is unavailable.
  const mayCancel = canWrite && isManager(user) && g.status === "ACCEPTED" && !g.vendorWorkOrderId;
  let cancelBlocked: string | null = null;
  if (mayCancel) {
    const liveReturn = g.purchaseReturns.find((r) => r.status !== "CANCELLED");
    const lot = await prisma.inventoryLot.findFirst({
      where: { OR: [{ grnLine: { grnId: g.id } }, { sourceType: "GRN", sourceId: g.id }] },
      select: { lotNo: true },
    });
    if (liveBills.length) cancelBlocked = `On vendor bill ${liveBills[0].number}: cancel the bill first`;
    else if (liveReturn) cancelBlocked = `Purchase return ${liveReturn.number} exists: cancel the return first`;
    else if (lot) cancelBlocked = `Lot ${lot.lotNo} was recorded against this receipt: void its lots first`;
    else if (g.po && (g.po.status === "SHORT_CLOSED" || g.po.status === "CANCELLED")) {
      cancelBlocked = `Purchase order ${g.po.number} is ${g.po.status === "SHORT_CLOSED" ? "short-closed" : "cancelled"}`;
    }
  }

  const terminal = GRN_TERMINAL[g.status]
    ? { label: GRN_TERMINAL[g.status], note: g.cancelledAt ? fmtDate(g.cancelledAt) : undefined }
    : null;
  const supplierDoc = g.supplierDocNo ? `${g.supplierDocNo}${g.supplierDocDate ? ` · ${fmtDate(g.supplierDocDate)}` : ""}` : "-";

  return (
    <div className="space-y-5">
      <PageHeader title={`Goods Receipt ${g.number}`} subtitle={`Supplier: ${g.party.name} · accepted quantity only posts available stock`}
        actions={<div className="flex flex-wrap items-center justify-end gap-2">
          <LinkButton href={`/grn/${g.id}/print`} label="Print" variant="secondary" />
          {canCreateBill && <LinkButton href={`/vendor-bills/new?grnId=${g.id}`} label="Create vendor bill" />}
          {mayCancel && (
            <ReasonPostButton endpoint={`/api/grn/${g.id}/cancel`} label="Cancel GRN…" title={`Cancel ${g.number}`}
              message="The accepted stock goes back out of the receiving stores, the receipt journal is reversed and the PO received quantities are rolled back. This cannot be undone."
              confirmLabel="Cancel GRN" icon="undo" blockedReason={cancelBlocked} />
          )}
          {canReject && (
            // The reason is stored on the lines (rejection register) and in the audit trail.
            <ReasonPostButton endpoint={`/api/grn/${g.id}/reject`} label="Reject GRN…" title={`Reject ${g.number}`}
              message="Nothing is posted to stock; the goods go back to the supplier and the supplier document number is freed. This cannot be undone."
              inputLabel="Reason for rejecting" placeholder="e.g. Wrong grade delivered, no mill test certificate"
              confirmLabel="Reject GRN" icon="x" />
          )}
          <DocActions backHref="/grn" actions={[]} />
        </div>} />
      <div className="overflow-x-auto">
        <StatusStepper steps={GRN_STEPS} current={g.status} terminal={terminal} />
      </div>
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={g.status} /> },
          { label: "Date", value: fmtDate(g.date) },
          { label: "Against PO", value: <DocLink base="/purchase-orders" doc={g.po} /> },
          { label: "Supplier doc (challan / invoice)", value: supplierDoc },
          { label: "Vendor work order", value: <DocLink base="/vendor-work-orders" doc={g.vendorWorkOrder} /> },
          { label: "Vendor delivery", value: g.vendorDeliveryChallan?.number ?? "-" },
          { label: "Vehicle", value: g.vehicleNo ?? "-" },
          { label: "GSTIN", value: g.party.gstin ?? "-" },
          { label: "Project", value: g.project
            ? (can(user.role, "pm") ? <Link href={`/pm/projects/${g.project.id}`} className={linkCls}>{g.project.code} · {g.project.name}</Link> : `${g.project.code} · ${g.project.name}`)
            : "-" },
          { label: "Notes", value: g.notes ?? "-" },
          ...(g.status === "CANCELLED"
            ? [{ label: "Cancelled", value: `${g.cancelReason ?? "No reason recorded"}${g.cancelledAt ? ` · ${fmtDateTime(g.cancelledAt)}` : ""}${cancelledBy ? ` · by ${cancelledBy.name}` : ""}` }]
            : []),
        ]} />
        <div className="mt-5">
          <LineTable columns={[
            { label: "Item" }, { label: "Store" }, { label: "Batch / expiry" }, { label: "Received" }, { label: "Accepted" },
            { label: "Rejected" }, { label: "QC" }, { label: "Billed" }, { label: "Rate" },
          ]}
            rows={g.lines.map((l) => {
              const q = qcByLine.get(l.id);
              const qv = q ? grnLineQcView(q) : null;
              const qcDoc = qv?.doc ?? null;
              const b = billing.get(l.id);
              const store = l.warehouse ?? l.vendorWorkOrderLine?.warehouse ?? null;
              const batch = [l.batchNo, l.mfgDate ? `mfg ${fmtDate(l.mfgDate)}` : null, l.expiryDate ? `exp ${fmtDate(l.expiryDate)}` : null].filter(Boolean).join(" · ");
              return {
                key: l.id,
                cells: [
                  <span key="i">{l.item.name}<span className="block text-[11px] text-slate-500">{l.item.code}</span></span>,
                  store ? `${store.code} · ${store.name}` : "-",
                  batch || "-",
                  fmtQty(Number(l.qty)),
                  fmtQty(Number(l.qtyAccepted)),
                  <span key="r">
                    {fmtQty(Number(l.qtyRejected))}
                    {l.rejectReason && Number(l.qtyRejected) > 0 && <span className="block text-[11px] text-rose-700">{l.rejectReason}</span>}
                  </span>,
                  qv ? (
                    <span key="q" className="inline-flex flex-col gap-0.5">
                      <Badge status={GRN_LINE_QC_TONE[qv.state]} label={GRN_LINE_QC_LABELS[qv.state]} />
                      {qv.advisory && <span className="text-[11px] text-slate-500">Advisory (QC gate not applied)</span>}
                      {qcDoc && (linkable.has(`/quality/${qcDoc.id}`)
                        ? <Link href={`/quality/${qcDoc.id}`} className={`text-[11px] ${linkCls}`}>{qcDoc.number}</Link>
                        : <span className="text-[11px] text-slate-500">{qcDoc.number}</span>)}
                    </span>
                  ) : "-",
                  b && g.status === "ACCEPTED" ? (
                    <span key="b">
                      {fmtQty(b.billed)}
                      <span className="block text-[11px] text-slate-500">
                        {BILLING_STATE_LABELS[billingState(b)]}{b.onDrafts > 0 ? ` · ${fmtQty(b.onDrafts)} on draft bills` : ""}
                      </span>
                    </span>
                  ) : fmtQty(Number(l.qtyBilled)),
                  l.rate ? fmtMoney(Number(l.rate)) : "-",
                ],
              };
            })} />
        </div>
      </div>

      {qc && (g.status === "PENDING" || qc.gateOn) && (
        <Card title="Inward quality check"
          actions={canStartInspection ? <LinkButton href={`/quality/new?grnId=${g.id}`} label="Start inspection" variant="secondary" /> : undefined}>
          <div className="space-y-1 px-4 py-3 text-sm text-slate-600">
            {g.status === "PENDING" ? (
              qc.ready
                ? <p>Every line that needs QC has a decision: the receipt can be accepted below.</p>
                : <p>{qcWaiting} line{qcWaiting === 1 ? "" : "s"} still waiting for an inward quality decision{qc.gateOn ? " (the QC gate is on: acceptance waits for it)" : ""}.</p>
            ) : (
              <p>QC gate on: accepted quantities follow the recorded quality decisions.</p>
            )}
          </div>
        </Card>
      )}

      {(bills.length > 0 || g.purchaseReturns.length > 0) && (
        <Card title="Billing and returns">
          <ul className="space-y-1 px-4 py-3 text-sm">
            {bills.map((b) => (
              <li key={`b${b.id}`} className="flex flex-wrap items-center gap-2">
                <span className="text-slate-500">Vendor bill</span>
                {canBillRead ? <Link href={`/vendor-bills/${b.id}`} className={linkCls}>{b.number}</Link> : <span>{b.number}</span>}
                <Badge status={b.status} />
                <span className="text-slate-500">{fmtMoney(Number(b.total))}</span>
              </li>
            ))}
            {g.purchaseReturns.map((r) => (
              <li key={`r${r.id}`} className="flex flex-wrap items-center gap-2">
                <span className="text-slate-500">Purchase return</span>
                {linkable.has(`/purchase-returns/${r.id}`) ? <Link href={`/purchase-returns/${r.id}`} className={linkCls}>{r.number}</Link> : <span>{r.number}</span>}
                <Badge status={r.status} />
              </li>
            ))}
          </ul>
          {billingView.note && (
            <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">{billingView.note}</p>
          )}
        </Card>
      )}

      {canWrite && g.status === "PENDING" && <GrnAcceptanceForm grnId={g.id} number={g.number} vendorLinked={Boolean(g.vendorWorkOrderId)}
        openQcIds={qcIds.filter((qcId) => linkable.has(`/quality/${qcId}`))} lines={g.lines.map((line) => ({
        id: line.id, item: { code: line.item.code, name: line.item.name }, qty: Number(line.qty), rate: line.rate ? Number(line.rate) : null,
        warehouseLabel: line.vendorWorkOrderLine?.warehouse ? `${line.vendorWorkOrderLine.warehouse.code} · ${line.vendorWorkOrderLine.warehouse.name}` : null,
      }))} />}
      <GrnLotsSection grnId={g.id} user={user} />
      <AuditHistory entity="GRN" id={g.id} />
    </div>
  );
}
