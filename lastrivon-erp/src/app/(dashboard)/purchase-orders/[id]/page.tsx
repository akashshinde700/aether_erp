import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { openableHrefs } from "@/lib/openableLinks";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { StatusStepper } from "@/components/dc/StatusStepper";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtMoney, fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { ADVANCE_PO_STATUSES, ADVANCE_STATUS_LABELS, advanceBalance } from "@/lib/advances";
import { checkGrant } from "@/lib/grants";
import { getControls } from "@/lib/controls";
import { poAcceptsReceipts } from "@/server/api/grnFlow";
import {
  PO_AMENDABLE_STATUSES, PO_CANCELLABLE_STATUSES, PO_EDITABLE_STATUSES, PO_SHORT_CLOSABLE_STATUSES, lastAmenderId, pendingReceipts,
} from "@/server/api/purchaseFlow";
import { poLineNetRate } from "@/lib/purchaseOrder";
import { stateName } from "@/lib/partyMaster";
import { PoCloseActions } from "../../purchase/pending-receipts/PoCloseActions";
import { PoRejectButton } from "./PoRejectButton";
import { poLineReceipt, purchaseOrderTrail, type TrailDoc } from "./_trail";
import Link from "next/link";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";

const PO_STEPS = [
  { key: "DRAFT", label: "Draft" },
  { key: "PENDING_APPROVAL", label: "Pending approval" },
  { key: "APPROVED", label: "Approved" },
  { key: "PARTIALLY_RECEIVED", label: "Partly received" },
  { key: "RECEIVED", label: "Received" },
];
const PO_TERMINAL: Record<string, string> = { REJECTED: "Rejected", CANCELLED: "Cancelled", SHORT_CLOSED: "Short-closed" };

/** One step of the REQ → RFQ → PO → GRN → VB trail; with `linkable`, only the documents in it link. */
function TrailStep({ label, docs, base, allowed, linkable, empty }: {
  label: string; docs: TrailDoc[]; base: string; allowed: boolean; linkable?: ReadonlySet<string>; empty: string;
}) {
  return (
    <li className="min-w-0">
      <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">{label}</div>
      {docs.length === 0 ? <div className="text-xs text-slate-400">{empty}</div> : (
        <ul className="mt-0.5 flex flex-wrap gap-1.5">
          {docs.map((d) => (
            <li key={d.id} className="flex items-center gap-1 text-sm">
              {allowed && (!linkable || linkable.has(`${base}/${d.id}`))
                ? <Link href={`${base}/${d.id}`} className={linkCls}>{d.number}</Link>
                : <span>{d.number}</span>}
              <Badge status={d.status} />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export default async function PurchaseOrderDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("purchase-orders");
  const canWrite = can(user.role, "purchase-orders", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const o = await prisma.purchaseOrder.findUnique({
    where: { id: recordId },
    include: {
      party: true,
      project: { select: { id: true, code: true, name: true } },
      lines: {
        orderBy: { id: "asc" },
        include: { item: true, requisitionLine: { select: { requisition: { select: { id: true, number: true } } } } },
      },
    },
  });
  if (!o) notFound();

  const openForReceipt = PO_SHORT_CLOSABLE_STATUSES.includes(o.status);
  // The RFQ step is shown only to roles that can read RFQs: for anyone else "No RFQ" would be a guess.
  const canRfq = can(user.role, "rfqs");
  const [trail, pending, controls, grant, grantForAmount, people, amender] = await Promise.all([
    purchaseOrderTrail(prisma, o.id, { withRfq: canRfq }),
    openForReceipt ? pendingReceipts(prisma, { poId: o.id }) : Promise.resolve(null),
    getControls(prisma),
    // Fresh grant checks (never the session): Reject / Short-close need the grant, Approve also the amount.
    checkGrant(user, "APPROVE_PO", prisma),
    o.status === "PENDING_APPROVAL" ? checkGrant(user, "APPROVE_PO", prisma, { amount: Number(o.total) }) : Promise.resolve(null),
    prisma.user.findMany({
      where: { id: { in: [o.createdById, o.approvedById].filter((v): v is number => typeof v === "number") } },
      select: { id: true, name: true },
    }),
    // Round 6: under maker-checker the latest amender is the maker of a re-approval.
    o.amendmentNo > 0 ? lastAmenderId(o.id, prisma) : Promise.resolve(null),
  ]);
  const nameOf = (uid: number | null) => (uid ? people.find((p) => p.id === uid)?.name ?? `User #${uid}` : null);
  // Indents link only inside the viewer's requisition row scope (a project engineer opens their own).
  const linkable = await openableHrefs(user, [
    ...trail.requisitions.map((r) => `/requisitions/${r.id}`),
    ...o.lines.map((l) => (l.requisitionLine?.requisition ? `/requisitions/${l.requisitionLine.requisition.id}` : null)),
  ]);

  const pendingByLine = new Map((pending?.rows ?? []).map((r) => [r.poLineId, r]));
  const receipts = o.lines.map((l) => ({ line: l, r: poLineReceipt(l, pendingByLine.get(l.id), openForReceipt) }));
  const sum = (pick: (r: (typeof receipts)[number]["r"]) => number) => receipts.reduce((s, x) => s + pick(x.r), 0);
  const totalReceived = sum((r) => r.received);
  const totalOpen = sum((r) => r.open);
  const totalOnPendingGrn = sum((r) => r.onPendingGrn);
  const hasPendingGrn = trail.grns.some((g) => g.status === "PENDING");
  const hasLiveGrn = trail.grns.some((g) => g.status === "PENDING" || g.status === "ACCEPTED");

  // Approve: APPROVE_PO within the limit, and not the maker under maker-checker (the server re-checks both).
  const awaiting = o.status === "PENDING_APPROVAL";
  const makerBlocked = controls.poMakerChecker && user.role !== "ADMIN" && (o.createdById === user.id || amender === user.id);
  const canApprove = awaiting && !!grantForAmount?.ok && !makerBlocked;
  const canReject = awaiting && grant.ok;
  let approvalNote = "";
  if (awaiting && grant.ok && !canApprove) {
    approvalNote = makerBlocked
      ? `You ${o.createdById === user.id ? "raised" : "amended"} this order: another approver must approve it (maker-checker).`
      : `${fmtMoney(Number(o.total))} exceeds your approval limit${grantForAmount?.limit != null ? ` of ${fmtMoney(grantForAmount.limit)}` : ""}: a higher approver must approve it.`;
  }

  const canCancel = canWrite && PO_CANCELLABLE_STATUSES.includes(o.status) && totalReceived <= 0 && !hasLiveGrn;
  const canShortClose = canWrite && grant.ok && PO_SHORT_CLOSABLE_STATUSES.includes(o.status)
    && totalReceived > 0 && totalOpen > 0 && !hasPendingGrn;
  const tolerancePct = Number(o.receiptTolerancePct);
  const canReceive = can(user.role, "grn", "write") && poAcceptsReceipts(o.status, tolerancePct);
  // Round 6: edit a draft / rejected order, amend an approved / partly received one (no GRN pending).
  const canEdit = canWrite && PO_EDITABLE_STATUSES.includes(o.status);
  const canAmend = canWrite && PO_AMENDABLE_STATUSES.includes(o.status) && !hasPendingGrn;
  const gstMode = Number(o.igst) > 0 ? "Inter-state: IGST" : Number(o.cgst) + Number(o.sgst) > 0 ? "Intra-state: CGST + SGST" : "No GST charged";
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const taxable = r2(o.lines.reduce((s, l) => s + Number(l.amount), 0));
  const lineDiscount = r2(Math.max(0, Number(o.subtotal) - Number(o.discount) - taxable));
  const totalRows: [string, number][] = [
    ["Subtotal", Number(o.subtotal)],
    ...(lineDiscount > 0.005 ? [["Line discounts", -lineDiscount] as [string, number]] : []),
    ...(Number(o.discount) > 0 ? [["Discount", -Number(o.discount)] as [string, number]] : []),
    ...(lineDiscount > 0.005 || Number(o.discount) > 0 ? [["Taxable", taxable] as [string, number]] : []),
    ...(Number(o.freight) > 0 ? [[`Freight (GST ${Number(o.freightGstRate)}%)`, Number(o.freight)] as [string, number]] : []),
    ...(Number(o.pnf) > 0 ? [[`P&F (GST ${Number(o.pnfGstRate)}%)`, Number(o.pnf)] as [string, number]] : []),
    ...(Number(o.cgst) > 0 ? [["CGST", Number(o.cgst)] as [string, number]] : []),
    ...(Number(o.sgst) > 0 ? [["SGST", Number(o.sgst)] as [string, number]] : []),
    ...(Number(o.igst) > 0 ? [["IGST", Number(o.igst)] as [string, number]] : []),
    ["GST", Number(o.gstTotal)],
  ];
  const shipTo = [o.shipToName, o.shipToAddress, o.shipToStateCode ? `State ${String(o.shipToStateCode).padStart(2, "0")} · ${stateName(o.shipToStateCode)}` : null]
    .filter(Boolean).join(" · ");

  // Party advances paid against this PO (module "advances").
  const canAdvances = can(user.role, "advances");
  const canPayAdvance = can(user.role, "advances", "write") && ADVANCE_PO_STATUSES.includes(o.status);
  const advances = canAdvances
    ? await prisma.partyAdvance.findMany({
      where: { purchaseOrderId: o.id },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      select: { id: true, number: true, date: true, amount: true, adjustedAmount: true, refundedAmount: true, status: true },
    })
    : [];
  const liveAdvances = advances.filter((a) => a.status !== "CANCELLED");

  const closedAt = o.status === "CANCELLED" ? o.cancelledAt : o.status === "SHORT_CLOSED" ? o.shortClosedAt : null;
  const terminal = PO_TERMINAL[o.status]
    ? { label: PO_TERMINAL[o.status], note: closedAt ? fmtDate(closedAt) : undefined }
    : null;
  const approvedBy = nameOf(o.approvedById);
  const raisedBy = nameOf(o.createdById);
  const closeItems = [
    ...(o.status === "REJECTED" ? [{ label: "Reject reason", value: o.rejectReason || "No reason recorded" }] : []),
    ...(o.cancelReason ? [{ label: "Cancel reason", value: `${o.cancelReason}${o.cancelledAt ? ` (${fmtDate(o.cancelledAt)})` : ""}` }] : []),
    ...(o.shortCloseReason ? [{ label: "Short-close reason", value: `${o.shortCloseReason}${o.shortClosedAt ? ` (${fmtDate(o.shortClosedAt)})` : ""}` }] : []),
  ];

  return (
    <div>
      <PageHeader title={`Purchase Order ${o.number}`} subtitle={`Supplier: ${o.party.name}${o.amendmentNo > 0 ? ` · Amendment ${o.amendmentNo}` : ""}`}
        actions={<div className="flex flex-wrap items-center justify-end gap-2">
          <LinkButton href={`/purchase-orders/${o.id}/print`} label="Print" variant="secondary" />
          {canEdit && <LinkButton href={`/purchase-orders/${o.id}/edit`} label="Edit" variant="secondary" />}
          {canAmend && <LinkButton href={`/purchase-orders/${o.id}/edit`} label="Amend" variant="secondary" />}
          {canReceive && <LinkButton href={`/grn/new?poId=${o.id}`} label="Receive (GRN)" />}
          {canPayAdvance && <LinkButton href={`/advances/new?direction=PAID&partyId=${o.partyId}&purchaseOrderId=${o.id}`} label="Pay advance" variant="secondary" />}
          {canReject && <PoRejectButton poId={o.id} number={o.number} />}
          <PoCloseActions poId={o.id} number={o.number} canShortClose={canShortClose} canCancel={canCancel} openQty={fmtQty(totalOpen)} />
          <DocActions backHref="/purchase-orders" actions={[
            { label: "Submit for approval", endpoint: `/api/purchase-orders/${o.id}/submit`, hidden: !canWrite || o.status !== "DRAFT" },
            { label: "Approve", endpoint: `/api/purchase-orders/${o.id}/approve`, variant: "success", hidden: !canApprove, confirm: `Approve ${o.number}?` },
          ]} />
        </div>} />
      <div className="mb-3 overflow-x-auto">
        <StatusStepper steps={PO_STEPS} current={o.status} terminal={terminal} />
      </div>
      {approvalNote && (
        <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">{approvalNote}</p>
      )}
      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <DetailGrid items={[
          { label: "Status", value: <Badge status={o.status} label={PO_TERMINAL[o.status]} /> },
          { label: "Date", value: fmtDate(o.date) },
          { label: "Expected", value: fmtDate(o.expectedDate) },
          { label: "GSTIN", value: o.party.gstin ?? "-" },
          { label: "Raised by", value: raisedBy ?? "-" },
          { label: "Approved by", value: approvedBy ? `${approvedBy}${o.approvedAt ? ` · ${fmtDateTime(o.approvedAt)}` : ""}` : (o.approvedAt ? fmtDateTime(o.approvedAt) : "-") },
          { label: "Project", value: o.project
            ? (can(user.role, "pm") ? <Link href={`/pm/projects/${o.project.id}`} className={linkCls}>{o.project.code} · {o.project.name}</Link> : `${o.project.code} · ${o.project.name}`)
            : "-" },
          { label: "Receipt tolerance", value: tolerancePct > 0 ? `${tolerancePct}% over the ordered qty` : "None (exact qty)" },
          { label: "GST", value: gstMode },
          { label: "Ship to", value: shipTo || "Our works" },
          ...(o.amendmentNo > 0
            ? [{ label: "Amendment", value: `No. ${o.amendmentNo}${o.amendedAt ? ` · ${fmtDate(o.amendedAt)}` : ""}${o.amendReason ? ` · ${o.amendReason}` : ""}` }]
            : []),
          ...closeItems,
        ]} />

        <section className="mt-5 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200" aria-label="Document trail">
          <h3 className="mb-2 text-sm font-semibold text-slate-800">Document trail</h3>
          <ol className={`grid gap-3 sm:grid-cols-2 ${canRfq ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}>
            <TrailStep label="Requisition" docs={trail.requisitions} base="/requisitions" allowed={can(user.role, "requisitions")} linkable={linkable} empty="Raised directly" />
            {canRfq && (
              <li className="min-w-0">
                <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">RFQ</div>
                {trail.rfq
                  ? <Link href={`/rfqs/${trail.rfq.id}/compare`} className={`text-sm ${linkCls}`}>From RFQ {trail.rfq.number}</Link>
                  : <div className="text-xs text-slate-400">No RFQ</div>}
              </li>
            )}
            <li className="min-w-0">
              <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">Purchase order</div>
              <div className="text-sm font-medium text-slate-800">{o.number}</div>
            </li>
            <TrailStep label="Goods receipts" docs={trail.grns} base="/grn" allowed={can(user.role, "grn")}
              empty={canReceive ? "Nothing received yet" : "None"} />
            <TrailStep label="Vendor bills" docs={trail.bills} base="/vendor-bills" allowed={can(user.role, "vendor-bills")} empty="Not billed yet" />
          </ol>
        </section>

        <div className="mt-5">
          <LineTable columns={[
            { label: "Item" }, { label: "Description" }, { label: "Ordered" }, { label: "Received" }, { label: "On pending GRN" },
            { label: "Short-closed" }, { label: "To arrive" }, { label: "Due" }, { label: "Rate" }, { label: "Disc %" }, { label: "Net rate" },
            { label: "GST %" }, { label: "Taxable" },
          ]}
            rows={receipts.map(({ line: l, r }) => ({ key: l.id, cells: [
              l.itemId ? (l.item?.code ?? `#${l.itemId}`) : "-",
              <span key="d">
                {l.description}
                {l.requisitionLine?.requisition && (
                  <span className="block text-[11px] text-slate-500">
                    Indent{" "}
                    {linkable.has(`/requisitions/${l.requisitionLine.requisition.id}`)
                      ? <Link href={`/requisitions/${l.requisitionLine.requisition.id}`} className={linkCls}>{l.requisitionLine.requisition.number}</Link>
                      : l.requisitionLine.requisition.number}
                  </span>
                )}
              </span>,
              fmtQty(r.ordered),
              fmtQty(r.received),
              r.onPendingGrn > 0 ? fmtQty(r.onPendingGrn) : "-",
              r.shortClosed > 0 ? fmtQty(r.shortClosed) : "-",
              <span key="t" className={r.overdue && r.toArrive > 0 ? "font-medium text-rose-700" : undefined}>
                {fmtQty(r.toArrive)}
                {r.overdue && r.toArrive > 0 && r.daysLate ? <span className="block text-[11px]">{r.daysLate} day{r.daysLate === 1 ? "" : "s"} late</span> : null}
              </span>,
              fmtDate(l.deliveryDate ?? o.expectedDate),
              fmtMoney(Number(l.rate)),
              Number(l.discountPct) > 0 ? `${Number(l.discountPct)}%` : "-",
              fmtMoney(poLineNetRate(l)),
              `${Number(l.gstRate)}%`,
              fmtMoney(Number(l.amount)),
            ] }))} />
          {openForReceipt && (
            <p className="mt-2 text-xs text-slate-500">
              Open {fmtQty(totalOpen)} · on pending GRN {fmtQty(totalOnPendingGrn)} · to arrive {fmtQty(sum((r) => r.toArrive))}
              {pending ? ` · pending value ${fmtMoney(pending.rows.reduce((s, x) => s + x.pendingValue, 0))} before GST` : ""}
            </p>
          )}
          <div className="mt-4 flex flex-col-reverse gap-4 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0 flex-1 text-sm">
              {o.terms ? (
                <>
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Terms &amp; conditions</h3>
                  <p className="mt-1 whitespace-pre-line text-slate-700">{o.terms}</p>
                </>
              ) : null}
            </div>
            <div className="w-full max-w-xs space-y-1 self-end text-sm" aria-label="Order totals">
              {totalRows.map(([label, value]) => (
                <div key={label} className="flex justify-between text-slate-600">
                  <span>{label}</span><span className="tabular-nums">{value < 0 ? `−${fmtMoney(-value)}` : fmtMoney(value)}</span>
                </div>
              ))}
              <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900">
                <span>Total</span><span className="tabular-nums">{fmtMoney(Number(o.total))}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      {advances.length > 0 && (
        <div className="mt-4 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-800">Advances paid against this order</h3>
            <span className="text-xs text-slate-500">
              {fmtMoney(liveAdvances.reduce((s, a) => s + Number(a.amount) - Number(a.refundedAmount), 0))} paid ·{" "}
              {fmtMoney(liveAdvances.reduce((s, a) => s + advanceBalance(a), 0))} not yet adjusted against bills
            </span>
          </div>
          <LineTable columns={[{ label: "Advance" }, { label: "Date" }, { label: "Amount" }, { label: "Unadjusted" }, { label: "Status" }]}
            rows={advances.map((a) => ({ key: a.id, cells: [
              <Link key="n" href={`/advances/${a.id}`} className={linkCls}>{a.number}</Link>,
              fmtDate(a.date),
              fmtMoney(Number(a.amount)),
              fmtMoney(a.status === "CANCELLED" ? 0 : advanceBalance(a)),
              <Badge key="s" status={a.status} label={ADVANCE_STATUS_LABELS[a.status]} />,
            ] }))} />
        </div>
      )}
      <AuditHistory entity="PurchaseOrder" id={o.id} className="mt-4" />
    </div>
  );
}
