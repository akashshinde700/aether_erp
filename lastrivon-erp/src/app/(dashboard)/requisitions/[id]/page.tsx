import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, Clock, Pencil } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { fmtDate, fmtDateInput, fmtDateTime, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { stockByItem } from "@/lib/stock";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { AuditHistory } from "@/components/AuditHistory";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { StatusStepper } from "@/components/dc/StatusStepper";
import {
  REQ_AUDIT_LABELS, REQ_CANCELLABLE_STATUSES, REQ_EDITABLE_STATUSES, REQ_PRIORITIES, REQ_STEPS, reqStatusLabel,
} from "@/components/requisition/meta";
import { hasGrant } from "@/lib/grants";
import { canManageRequisition, requisitionScope } from "@/server/api/requisitions";
import { preferredTerms, vendorTermsFor } from "@/server/api/purchaseFlow";
import { ConvertPanel, type ConvertTerms } from "./ConvertPanel";
import { requisitionOrigin, requisitionSourceLabel } from "./_origin";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";
/** Round-3 history entries the shared REQ_AUDIT_LABELS does not name yet. */
const EXTRA_AUDIT_LABELS: Record<string, string> = { REOPEN: "re-opened for ordering", CLOSE: "closed (the rest is not needed)" };
const OPEN_RFQ = new Set(["DRAFT", "SENT", "QUOTED", "AWARDED"]);

export default async function RequisitionDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("requisitions");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const req = await prisma.purchaseRequisition.findFirst({
    where: { AND: [{ id: recordId }, requisitionScope(user)] },
    include: {
      department: { select: { id: true, name: true } },
      requestedBy: { select: { id: true, name: true, email: true } },
      approvedBy: { select: { id: true, name: true } },
      // Round 3 · B1 demand links: where the indent came from.
      project: { select: { id: true, code: true, name: true } },
      jobcard: { select: { id: true, number: true, status: true } },
      materialRequirement: { select: { id: true, number: true, status: true, jobcardId: true } },
      lines: {
        orderBy: { id: "asc" },
        include: {
          item: { select: { id: true, code: true, name: true, minStock: true, purchaseRate: true, preferredVendorId: true, uom: { select: { code: true } } } },
          vendor: { select: { id: true, name: true } },
        },
      },
    },
  });
  if (!req) notFound();

  const seeRfqs = can(user.role, "rfqs", "read");
  const [history, orders, stock, rfqs, mrpLine, indentApprover, origin] = await Promise.all([
    prisma.auditLog.findMany({ where: { entity: "PurchaseRequisition", entityId: req.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    prisma.purchaseOrder.findMany({
      where: {
        OR: [
          ...(req.purchaseOrderId ? [{ id: req.purchaseOrderId }] : []),
          // convert writes "Against requisition REQ-… — purpose" on every PO it creates
          { notes: `Against requisition ${req.number}` },
          { notes: { startsWith: `Against requisition ${req.number} — ` } },
          // round 3: PO lines linked to this requisition's lines (convert, indent-linked POs, RFQ awards)
          { lines: { some: { requisitionLine: { requisitionId: req.id } } } },
        ],
      },
      orderBy: { id: "asc" },
      include: { party: { select: { name: true } } },
    }),
    stockByItem(),
    seeRfqs ? prisma.rfq.findMany({ where: { requisitionId: req.id }, orderBy: { id: "asc" }, select: { id: true, number: true, status: true } }) : Promise.resolve([]),
    can(user.role, "mrp", "read")
      ? prisma.mrpLine.findFirst({ where: { requisitionId: req.id }, orderBy: { id: "asc" }, select: { run: { select: { id: true, number: true } } } })
      : Promise.resolve(null),
    hasGrant(user, "APPROVE_INDENT"),
    // Project / work order / material requirement the indent came from, linked only where the viewer may open them.
    requisitionOrigin(req, user),
  ]);
  const emails = [...new Set(history.map((h) => h.userEmail).filter((x): x is string => Boolean(x)))];
  const people = emails.length ? await prisma.user.findMany({ where: { email: { in: emails } }, select: { email: true, name: true } }) : [];
  const nameOf = new Map(people.map((p) => [p.email, p.name]));

  const today = todayISO();
  // Indent approvers: ADMIN, MANAGER and holders of the APPROVE_INDENT grant (round 3 · B1).
  const isApprover = indentApprover;
  const canWrite = can(user.role, "requisitions", "write");
  const manage = canWrite && canManageRequisition(user, req);
  const ownRequest = req.requestedById === user.id;
  const canReview = isApprover && req.status === "PENDING_APPROVAL" && (!ownRequest || user.role === "ADMIN");
  const orderedOf = (l: (typeof req.lines)[number]) => Number(l.orderedQty);
  // Some line still has quantity that is not on a purchase order (convert / RFQ / "partly ordered" need it).
  const qtyLeft = req.lines.some((l) => orderedOf(l) < Number(l.qty) - 0.0005);
  const canConvert = req.status === "APPROVED" && qtyLeft && can(user.role, "purchase-orders", "write");
  const purchasing = user.role === "ADMIN" || user.role === "MANAGER" || user.role === "STAFF";
  const canCancel = manage && REQ_CANCELLABLE_STATUSES.includes(req.status) && (req.status !== "APPROVED" || purchasing);
  // The cancel endpoint closes (→ ORDERED) an approved requisition with anything on order, so the button says so.
  const someOrdered = req.status === "APPROVED" && req.lines.some((l) => orderedOf(l) > 0.0005);
  const partlyOrdered = someOrdered && qtyLeft;
  const openRfq = rfqs.find((q) => OPEN_RFQ.has(q.status)) ?? null;
  const seePos = can(user.role, "purchase-orders", "read");
  const editable = manage && REQ_EDITABLE_STATUSES.includes(req.status);
  const total = req.lines.reduce((s, l) => s + Number(l.qty) * Number(l.estRate ?? 0), 0);
  const overdue = req.requiredBy && ["PENDING_APPROVAL", "APPROVED"].includes(req.status) && fmtDateInput(req.requiredBy) < today;
  const cancelled = req.status === "CANCELLED";
  const rejected = req.status === "REJECTED";
  const cancelNote = req.cancelReason
    ?? (cancelled && req.rejectReason?.startsWith("Cancelled: ") ? req.rejectReason.slice("Cancelled: ".length) : null);

  const terminal = cancelled ? { label: "Cancelled", note: cancelNote ?? undefined } : rejected ? { label: "Rejected" } : null;
  const priorityLabel = REQ_PRIORITIES.find((p) => p.value === req.priority)?.label ?? req.priority;
  const vendors = canConvert
    ? await prisma.party.findMany({ where: { isActive: true, type: { not: "CUSTOMER" } }, orderBy: { name: "asc" }, select: { id: true, code: true, name: true, city: true } })
    : [];
  // Vendor price list (ItemVendor) for the convert defaults: rate and MOQ per (item, vendor).
  const priceList = canConvert ? await vendorTermsFor(req.lines.map((l) => l.itemId), prisma) : new Map<string, never>();
  const convertTerms: ConvertTerms = {};
  for (const [k, t] of priceList) convertTerms[k] = { rate: t.lastRate, moq: t.moq };
  const vendorIds = new Set(vendors.map((v) => v.id));
  const defaultVendor = (l: (typeof req.lines)[number]) => {
    // Active suppliers only: a vendor deactivated since the indent was raised is not offered.
    if (l.vendorId && vendorIds.has(l.vendorId)) return l.vendorId;
    const preferred = preferredTerms(priceList, l.itemId)?.partyId ?? null;
    if (preferred && vendorIds.has(preferred)) return preferred;
    return l.item.preferredVendorId && vendorIds.has(l.item.preferredVendorId) ? l.item.preferredVendorId : null;
  };
  const requiredIso = req.requiredBy ? fmtDateInput(req.requiredBy) : "";

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Requisition ${req.number}`}
        subtitle={`${req.department?.name ?? "No department"} · requested by ${req.requestedBy?.name ?? "-"} · ${priorityLabel} priority`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {editable && (
              <Link href={`/requisitions/${req.id}/edit`} className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50">
                <Pencil className="h-3.5 w-3.5" /> {rejected ? "Correct & resubmit" : "Edit"}
              </Link>
            )}
            {req.status === "APPROVED" && qtyLeft && can(user.role, "rfqs", "write") && !openRfq && (
              <LinkButton href={`/rfqs/new?requisitionId=${req.id}`} label="Request quotations" variant="secondary" />
            )}
            {canConvert && (
              <ConvertPanel
                requisitionId={req.id}
                requisitionNumber={req.number}
                lines={req.lines.map((l) => ({
                  id: l.id, itemId: l.itemId, itemCode: l.item.code, itemName: l.item.name, uom: l.item.uom?.code ?? null,
                  qty: Number(l.qty), ordered: orderedOf(l),
                  estRate: l.estRate !== null ? Number(l.estRate) : null,
                  purchaseRate: l.item.purchaseRate !== null ? Number(l.item.purchaseRate) : null,
                  vendorId: defaultVendor(l),
                }))}
                vendors={vendors}
                terms={convertTerms}
                defaultExpectedDate={requiredIso && requiredIso > today ? requiredIso : today}
                today={today}
                blockedBy={openRfq?.number ?? null}
              />
            )}
            <DocActions backHref="/requisitions" actions={[
              {
                label: "Submit for approval", endpoint: `/api/requisitions/${req.id}/submit`, variant: "primary",
                hidden: !editable || req.lines.length === 0,
                confirm: `Submit ${req.number} for approval? Managers are notified.`,
              },
              {
                label: "Approve", endpoint: `/api/requisitions/${req.id}/approve`, variant: "success",
                hidden: !canReview,
                confirm: `Approve ${req.number} (${fmtMoney(total)} estimated)? Purchasing can then raise the purchase order.`,
              },
              {
                label: "Reject", endpoint: `/api/requisitions/${req.id}/reject`, variant: "danger",
                hidden: !canReview,
                prompt: { key: "reason", required: true, message: `Reject ${req.number}? The requester sees this reason and can correct and resubmit.\n\nReason (required):` },
              },
              {
                label: someOrdered ? (qtyLeft ? "Close the rest" : "Mark as ordered") : "Cancel requisition", endpoint: `/api/requisitions/${req.id}/cancel`,
                hidden: !canCancel,
                confirm: someOrdered
                  ? qtyLeft
                    ? `Close ${req.number}? What is already on purchase orders stays; the rest is dropped.`
                    : `Mark ${req.number} as ordered? Every line is already on a purchase order.`
                  : `Cancel ${req.number}? It cannot be reopened.`,
                prompt: { key: "reason", message: someOrdered ? (qtyLeft ? "Optional reason for closing the rest:" : "Optional note:") : "Optional reason for cancelling:" },
              },
            ]} />
          </div>
        }
      />

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <StatusStepper steps={REQ_STEPS} current={req.status} terminal={terminal} />
        {rejected && req.rejectReason && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> Rejected: {req.rejectReason}
            {editable ? " — edit it and submit again." : ""}
          </p>
        )}
        {req.status === "PENDING_APPROVAL" && !canReview && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
            <Clock className="mt-0.5 h-4 w-4 shrink-0" />
            {isApprover && ownRequest ? "You raised this requisition — another manager or an Admin must approve it." : "Waiting for a manager to approve."}
          </p>
        )}
        {req.status === "APPROVED" && !canConvert && (
          <p className="mt-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-emerald-200">
            {qtyLeft ? "Approved — purchasing will raise the purchase order." : "Every line is on a purchase order."}
          </p>
        )}
        {partlyOrdered && (
          <p className="mt-4 rounded-md bg-sky-50 px-3 py-2 text-sm text-sky-800 ring-1 ring-sky-200">
            Partly ordered — the remaining quantity can go on another purchase order.
          </p>
        )}
        {openRfq && req.status === "APPROVED" && (
          <p className="mt-4 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
            <Clock className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Quotations are being collected on{" "}
              {seeRfqs ? <Link href={`/rfqs/${openRfq.id}`} className="font-medium underline">{openRfq.number}</Link> : openRfq.number}
              {" "}— award or cancel it before raising a purchase order here.</span>
          </p>
        )}
        {cancelled && cancelNote && (
          <p className="mt-4 rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-700 ring-1 ring-slate-200">Cancelled: {cancelNote}</p>
        )}
        {overdue && (
          <p className="mt-3 flex items-start gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">
            <Clock className="mt-0.5 h-4 w-4 shrink-0" /> Required by {fmtDate(req.requiredBy)} — that date has passed.
          </p>
        )}
      </div>

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex items-center gap-2">
          <Badge status={req.status} label={reqStatusLabel(req.status)} />
          <Badge status={req.priority === "URGENT" ? "OVERDUE" : "PLAIN"} label={`${priorityLabel} priority`} />
        </div>
        <DetailGrid items={[
          { label: "Date", value: fmtDate(req.date) },
          { label: "Required by", value: fmtDate(req.requiredBy) },
          { label: "Department", value: req.department?.name ?? "-" },
          { label: "Requested by", value: req.requestedBy?.name ?? "-" },
          { label: "Approved by", value: req.approvedBy ? `${req.approvedBy.name}${req.approvedAt ? ` · ${fmtDateTime(req.approvedAt)}` : ""}` : "-" },
          { label: "Estimated total", value: fmtMoney(total) },
          { label: "Purchase order", value: orders.length ? (
            <span className="space-x-2">{orders.map((o) => seePos
              ? <Link key={o.id} href={`/purchase-orders/${o.id}`} className={linkCls}>{o.number}</Link>
              : <span key={o.id}>{o.number}</span>)}</span>
          ) : "-" },
          { label: "Lines", value: String(req.lines.length) },
          ...(rfqs.length ? [{ label: "Quotations (RFQ)", value: (
            <span className="space-x-2">{rfqs.map((q) => <Link key={q.id} href={`/rfqs/${q.id}`} className={linkCls}>{q.number} ({q.status.toLowerCase()})</Link>)}</span>
          ) }] : []),
          ...origin.map((o) => ({ label: o.label, value: (
            <span>
              {o.href ? <Link href={o.href} className={linkCls}>{o.text}</Link> : o.text}
              {o.status && <> <span className="text-xs font-normal text-slate-500">({o.status})</span></>}
            </span>
          ) })),
          { label: "Source", value: mrpLine?.run
            ? <span>Raised from MRP run <Link href={`/mrp/${mrpLine.run.id}`} className={linkCls}>{mrpLine.run.number}</Link></span>
            : <span title={req.source ?? undefined}>{requisitionSourceLabel(req.source)}</span> },
        ]} />
        {req.purpose && <p className="mt-4 whitespace-pre-line rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600"><b className="text-slate-700">Purpose:</b> {req.purpose}</p>}

        <div className="mt-5">
          <LineTable
            columns={[{ label: "#" }, { label: "Item" }, { label: "Qty" }, { label: "Ordered" }, { label: "In stock now" }, { label: "Est. rate" }, { label: "Amount" }, { label: "Vendor" }, { label: "Remarks" }]}
            rows={req.lines.map((l, i) => {
              const onHand = stock[l.itemId] ?? 0;
              const low = onHand < Number(l.item.minStock ?? 0);
              return {
                key: l.id,
                cells: [
                  i + 1,
                  <div key="i">
                    <div className="font-medium text-slate-800">{l.item.name}</div>
                    <Link href={`/items/${l.item.id}`} className="text-[11px] text-indigo-600 hover:underline">{l.item.code}</Link>
                  </div>,
                  `${fmtQty(Number(l.qty))} ${l.item.uom?.code ?? ""}`,
                  <span key="o" className={orderedOf(l) >= Number(l.qty) - 0.0005 ? "text-emerald-700" : orderedOf(l) > 0 ? "text-sky-700" : "text-slate-400"}>
                    {fmtQty(orderedOf(l))}{orderedOf(l) > 0 && orderedOf(l) < Number(l.qty) - 0.0005 ? ` · ${fmtQty(Number(l.qty) - orderedOf(l))} left` : ""}
                  </span>,
                  <span key="s" className={low ? "text-amber-700" : undefined}>{fmtQty(onHand)}{low ? " · below min" : ""}</span>,
                  l.estRate !== null ? fmtMoney(Number(l.estRate)) : "-",
                  l.estRate !== null ? fmtMoney(Number(l.qty) * Number(l.estRate)) : "-",
                  l.vendor ? <Link key="v" href={`/parties/${l.vendor.id}`} className={linkCls}>{l.vendor.name}</Link> : <span key="v" className="text-slate-400">not chosen</span>,
                  l.remarks ?? "",
                ],
              };
            })}
          />
        </div>
      </div>

      {orders.length > 0 && (
        <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">Purchase orders raised</h2>
          <LineTable
            columns={[{ label: "PO" }, { label: "Date" }, { label: "Vendor" }, { label: "Total" }, { label: "Status" }]}
            rows={orders.map((o) => ({
              key: o.id,
              cells: [
                seePos
                  ? <Link key="n" href={`/purchase-orders/${o.id}`} className="font-medium text-indigo-700 hover:underline">{o.number}</Link>
                  : <span key="n" className="font-medium text-slate-800">{o.number}</span>,
                fmtDate(o.date),
                o.party.name,
                fmtMoney(Number(o.total)),
                <Badge key="s" status={o.status} />,
              ],
            }))}
          />
        </div>
      )}

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="mb-3 text-sm font-semibold text-slate-800">Approval history</h2>
        {history.length === 0 ? (
          <p className="text-sm text-slate-400">No activity recorded yet.</p>
        ) : (
          <ol className="space-y-2">
            {history.map((h) => (
              <li key={h.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                <span className="w-40 shrink-0 text-xs text-slate-400">{fmtDateTime(h.createdAt)}</span>
                <span className="font-medium text-slate-800">{REQ_AUDIT_LABELS[h.action] ?? EXTRA_AUDIT_LABELS[h.action] ?? h.action.toLowerCase()}</span>
                <span className="text-slate-500">by {h.userEmail ? nameOf.get(h.userEmail) ?? h.userEmail : "system"}</span>
                {h.action === "REJECT" && rejected && req.rejectReason && <span className="text-xs text-rose-600">— {req.rejectReason}</span>}
                {(h.action === "CANCEL" || h.action === "CLOSE") && cancelNote && <span className="text-xs text-slate-500">— {cancelNote}</span>}
                {h.action === "CONVERT" && orders.length > 0 && <span className="text-xs text-slate-500">— {orders.map((o) => o.number).join(", ")}</span>}
              </li>
            ))}
          </ol>
        )}
      </div>

      {/* Every audit row with its field changes and attachments; collapsed (loads on open) under the approval summary. */}
      <AuditHistory entity="PurchaseRequisition" id={req.id} title="Audit trail" defaultOpen={false} />
    </div>
  );
}
