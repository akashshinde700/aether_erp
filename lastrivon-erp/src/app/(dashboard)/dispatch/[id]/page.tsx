import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable } from "@/components/DocDetail";
import { fmtDate, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { can } from "@/lib/permissions";
import { isManager } from "@/lib/auth";
import { openableHrefs } from "@/lib/openableLinks";
import { BillToShiftPanel } from "@/components/BillToShiftPanel";
import { findJobworkTransaction } from "@/server/api/jobworkTransactions";
import Link from "next/link";
import { EwbPanel } from "@/components/eway/EwbPanel";
import { DocLotsSection } from "@/components/lots/DocLotsSection";
import { AuditHistory } from "@/components/AuditHistory";
import { DocLinks } from "@/components/DocLink";
import { SalesActionBar, type BarAction } from "../../sales-orders/[id]/_kit/SalesActionBar";
import { DocStepper } from "../../sales-orders/[id]/_kit/DocStepper";
import { dispatchStepper } from "../../sales-orders/[id]/_kit/steps";
import { InspectionForm } from "./InspectionForm";
import { loadDispatchView } from "./data";
import { addressOneLine } from "@/server/api/partyAddresses";

export const dynamic = "force-dynamic";

const linkCls = "text-indigo-700 hover:underline";

export default async function DispatchDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("dispatch");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const view = await loadDispatchView(recordId, user);
  if (!view) notFound();
  const { d, invoice, shipped, orderLine, inspection, billing, billedInvoices, flags } = view;
  const transaction = d.transactionId ? await findJobworkTransaction(d.transactionId) : null;
  const shiftParties = transaction ? await prisma.party.findMany({
    where: { isActive: true, type: { in: ["CUSTOMER", "BOTH"] } },
    orderBy: { name: "asc" }, select: { id: true, name: true, code: true },
  }) : [];
  // Row-scoped links (transaction, jobcard, pre-dispatch checks) open only inside the viewer's scope.
  const linkable = await openableHrefs(user, [
    transaction ? `/jobwork-transactions/${transaction.id}` : null,
    d.jobcard ? `/jobcards/${d.jobcard.id}` : null,
    ...inspection.qualityChecks.map((q) => `/quality/${q.id}`),
  ]);
  // A draft shows the inspection step whenever one applies; a shipped or cancelled challan only when
  // it was actually inspected (one dispatched before the control was switched on never was).
  const stepper = dispatchStepper({ status: d.status, inspection: d.status === "DRAFT" ? inspection.applies : inspection.recorded, inspected: inspection.recorded });
  const store = d.warehouse ? `${d.warehouse.code} · ${d.warehouse.name}` : "the default store (WH-FG for finished goods, WH-MAIN otherwise)";
  const wasDispatched = d.status === "DISPATCHED";
  // Round 6: transport details and the ship-to address stay editable until the challan is cancelled.
  const canWrite = can(user.role, "dispatch", "write");
  const shipTos = canWrite && d.status !== "CANCELLED"
    ? await prisma.partyAddress.findMany({
        where: { partyId: d.partyId, OR: [{ isActive: true }, ...(d.shipToAddressId ? [{ id: d.shipToAddressId }] : [])] },
        orderBy: [{ isDefault: "desc" }, { label: "asc" }],
        select: { id: true, label: true, addressLine: true, city: true, pincode: true, isDefault: true },
      })
    : [];

  const actions: BarAction[] = [
    {
      id: "transport", label: "Transport details", endpoint: `/api/dispatch/${d.id}/transport`,
      hidden: !canWrite || d.status === "CANCELLED",
      form: {
        title: `Transport details — ${d.number}`,
        description: "Transporter, lorry receipt and the consignee address print on the challan and fill the e-way bill.",
        submitLabel: "Save",
        fields: [
          { key: "transporterName", label: "Transporter", type: "text", maxLength: 100, defaultValue: d.transporterName ?? d.party.transporterName ?? "" },
          { key: "lrNo", label: "LR / docket no.", type: "text", maxLength: 30, defaultValue: d.lrNo ?? "" },
          { key: "lrDate", label: "LR date", type: "date", defaultValue: d.lrDate ? d.lrDate.toISOString().slice(0, 10) : "", max: todayISO() },
          {
            key: "shipToAddressId", label: "Ship to", type: "select", defaultValue: d.shipToAddressId ?? "",
            opts: [{ value: "", label: "— Billing / party ship-to address —" }, ...shipTos.map((a) => ({ value: a.id, label: `${addressOneLine(a)}${a.isDefault ? " (default)" : ""}` }))],
            hint: shipTos.length ? undefined : "Add ship-to addresses on the party page.",
          },
        ],
      },
      success: "Transport details saved.",
    },
    {
      id: "dispatch", label: "Dispatch (stock OUT)", endpoint: `/api/dispatch/${d.id}/dispatch`, variant: "primary",
      hidden: !flags.dispatch, disabledReason: flags.dispatchBlocked ?? undefined,
      confirm: `Dispatch ${d.number}? Stock goes OUT from ${store}.`,
    },
    { id: "deliver", label: "Mark delivered", endpoint: `/api/dispatch/${d.id}/deliver`, variant: "success", hidden: !flags.deliver },
    {
      id: "create-invoice", label: "Create invoice", endpoint: `/api/dispatch/${d.id}/create-invoice`, hidden: !flags.createInvoice,
      confirm: `Create a draft invoice for what ${d.number} has left to bill?`, after: { kind: "pushId", base: "/invoices/" },
    },
    {
      id: "cancel", label: "Cancel", endpoint: `/api/dispatch/${d.id}/cancel`, variant: "danger",
      hidden: !flags.cancel && !flags.cancelBlocked, disabledReason: flags.cancelBlocked ?? undefined,
      // A dispatched challan needs a reason (ReasonDialog); a draft's reason is optional, so it uses
      // the form dialog (the ReasonDialog always marks its box required).
      ...(wasDispatched
        ? {
            reason: {
              key: "reason", title: `Cancel ${d.number}`, tone: "danger" as const, confirmLabel: "Cancel challan",
              label: "Why is the dispatch cancelled?", minLength: 3,
              message: "Stock returns IN, the cost of goods is reversed and the sales order is restored.",
              placeholder: "e.g. Customer postponed the delivery",
            },
          }
        : {
            form: {
              title: `Cancel ${d.number}`, submitLabel: "Cancel challan",
              description: "The draft challan is cancelled; nothing has left the store.",
              fields: [{ key: "reason", label: "Reason (optional)", type: "textarea" as const, maxLength: 500, placeholder: "e.g. Customer postponed the delivery" }],
            },
          }),
      success: "Challan cancelled.",
    },
  ];

  const showOrderLine = d.lines.some((l) => l.salesOrderLineId);
  const showSplit = view.hasLineSplit;
  const showInvoiced = view.hasInvoicedQty || Boolean(billing?.preview.invoices.length);

  return (
    <div className="space-y-5">
      <PageHeader title={`Dispatch Challan ${d.number}`} subtitle={`Customer: ${d.party.name}`}
        actions={<div className="flex flex-wrap items-start justify-end gap-2">
          <LinkButton href={`/dispatch/${d.id}/print`} label="Print challan" variant="secondary" />
          <SalesActionBar backHref="/dispatch" actions={actions} />
        </div>} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-5"><DocStepper model={stepper} label="Dispatch progress" /></div>
        <DetailGrid items={[
          { label: "Status", value: <Badge status={d.status} /> },
          { label: "Date", value: fmtDate(d.date) },
          ...(d.deliveredAt ? [{ label: "Delivered on", value: fmtDate(d.deliveredAt) }] : []),
          { label: "Dispatch warehouse", value: d.warehouse ? `${d.warehouse.code} · ${d.warehouse.name}` : "Default (by item type)" },
          { label: "Transaction", value: transaction
            ? (linkable.has(`/jobwork-transactions/${transaction.id}`) ? <Link href={`/jobwork-transactions/${transaction.id}`} className={linkCls}>{transaction.number}</Link> : transaction.number)
            : "-" },
          { label: "Inward Party", value: transaction?.inwardParty.name ?? "-" },
          { label: "Outward Party", value: transaction?.outwardParty.name ?? d.party.name },
          { label: "Bill To Party", value: transaction?.billToParty.name ?? "-" },
          { label: "Original Party", value: transaction?.originalBillToParty.name ?? "-" },
          { label: "Jobcard / Inward", value: d.jobcard
            ? (linkable.has(`/jobcards/${d.jobcard.id}`)
              ? <Link href={`/jobcards/${d.jobcard.id}`} className={linkCls}>{d.jobcard.number} · Inward #{d.jobcard.inwardMovementId ?? "-"}</Link>
              : `${d.jobcard.number} · Inward #${d.jobcard.inwardMovementId ?? "-"}`)
            : "-" },
          { label: "Sales order", value: d.salesOrder ? <Link href={`/sales-orders/${d.salesOrder.id}`} className={linkCls}>{d.salesOrder.number}</Link> : "-" },
          { label: "Invoice", value: invoice ? <Link href={`/invoices/${invoice.id}`} className={linkCls}>{invoice.number}</Link> : "-" },
          ...(billedInvoices.length ? [{ label: "Invoiced on", value: <DocLinks base="/invoices" docs={billedInvoices} /> }] : []),
          { label: "Vehicle", value: d.vehicleNo ?? "-" },
          { label: "Driver", value: d.driverName ? `${d.driverName}${d.driverPhone ? ` · ${d.driverPhone}` : ""}` : "-" },
          { label: "E-way bill", value: d.ewayBillNo ?? "-" },
          { label: "Transporter", value: d.transporterName ?? "-" },
          { label: "LR no. / date", value: d.lrNo ? `${d.lrNo}${d.lrDate ? ` · ${fmtDate(d.lrDate)}` : ""}` : "-" },
          { label: "Ship to", value: d.shipToAddress ? addressOneLine(d.shipToAddress) : "Billing / party ship-to address" },
          { label: "GSTIN", value: d.party.gstin ?? "-" },
          { label: "State", value: d.party.stateCode ? String(d.party.stateCode).padStart(2, "0") : "-" },
          ...(inspection.inspectedAt ? [{ label: "Inspected", value: `${fmtDate(inspection.inspectedAt)}${inspection.inspectedBy ? ` · ${inspection.inspectedBy}` : ""}` }] : []),
        ]} />
        <div className="mt-5">
          <LineTable
            columns={[
              { label: "Item" }, { label: "Code" }, ...(showOrderLine ? [{ label: "Order line" }] : []), { label: "Qty" },
              ...(showSplit ? [{ label: "Accepted" }, { label: "Rejected" }] : []),
              ...(showInvoiced ? [{ label: "Invoiced" }] : []),
              { label: "Vs invoice" },
            ]}
            rows={d.lines.map((l) => {
              const sent = shipped.get(l.itemId);
              const ol = l.salesOrderLineId ? orderLine.get(l.salesOrderLineId) : undefined;
              const rejected = Number(l.rejectedQty);
              return {
                key: l.id,
                cells: [
                  l.item.name, l.item.code,
                  ...(showOrderLine ? [ol ? `Line ${ol.no} · ${fmtQty(ol.qtyDispatched)}/${fmtQty(ol.qty)} dispatched` : "-"] : []),
                  fmtQty(Number(l.qty)),
                  ...(showSplit ? [
                    l.acceptedQty === null ? "-" : fmtQty(Number(l.acceptedQty)),
                    rejected > 0
                      ? <span key="rej" className="text-rose-700">{fmtQty(rejected)}{l.rejectionNotes ? <span className="block text-xs text-slate-500">{l.rejectionNotes}</span> : null}</span>
                      : "-",
                  ] : []),
                  ...(showInvoiced ? [fmtQty(Number(l.invoicedQty))] : []),
                  sent !== undefined ? `${fmtQty(sent)} shipped` : "-",
                ],
              };
            })} />
        </div>
        {d.notes && <p className="mt-3 whitespace-pre-line text-sm text-slate-500">{d.notes}</p>}
        {d.salesOrder && (
          <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
            Order coverage: {d.salesOrder.lines.map((l) => `${fmtQty(Number(l.qtyDispatched))}/${fmtQty(Number(l.qty))}`).join(" · ")} dispatched
          </p>
        )}
      </div>

      <DocLotsSection refType="DISPATCH" refId={d.id} user={user} />

      {inspection.applies && (
        <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label="Pre-dispatch inspection" data-testid="dispatch-inspection">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-800">Pre-dispatch inspection</h2>
            <span className="text-xs text-slate-500">
              {inspection.required ? "Required before dispatch (company control)" : "Raised for this challan"}
            </span>
          </div>
          <div className="space-y-3 px-4 py-4 text-sm">
            {inspection.qualityChecks.length > 0 && (
              <ul className="space-y-1">
                {inspection.qualityChecks.map((q) => (
                  <li key={q.id} className="flex flex-wrap items-center gap-2">
                    {linkable.has(`/quality/${q.id}`)
                      ? <Link href={`/quality/${q.id}`} className={`font-medium ${linkCls}`}>{q.number}</Link>
                      : <span className="font-medium text-slate-800">{q.number}</span>}
                    <Badge status={q.result} />
                    <span className="text-xs text-slate-500">
                      {q.acceptedQty !== null ? `${fmtQty(q.acceptedQty)} accepted` : ""}
                      {q.rejectedQty !== null && q.rejectedQty > 0 ? ` · ${fmtQty(q.rejectedQty)} rejected` : ""}
                      {q.decidedAt ? ` · decided ${fmtDate(q.decidedAt)}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {inspection.recorded ? (
              <p className="text-slate-600">
                Inspection recorded{inspection.inspectedAt ? ` on ${fmtDate(inspection.inspectedAt)}` : ""}{inspection.inspectedBy ? ` by ${inspection.inspectedBy}` : ""}.
                {d.status === "DRAFT" ? " The challan ships the accepted quantities." : ""}
              </p>
            ) : d.status !== "DRAFT" ? (
              <p className="text-slate-500">No line-wise inspection was recorded on this challan.</p>
            ) : flags.inspect ? (
              <InspectionForm
                dispatchId={d.id}
                number={d.number}
                lines={d.lines.map((l) => ({ id: l.id, itemCode: l.item.code, itemName: l.item.name, uom: l.item.uom?.code ?? "", qty: Number(l.qty) }))}
              />
            ) : (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
                Waiting for the inspection: someone with the QC sign-off grant records the accepted and rejected quantities here
                {inspection.canSeeQuality ? " or on the quality screen" : ""} before the challan can be dispatched.
              </p>
            )}
          </div>
        </section>
      )}

      {billing && (
        <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label="Billing" data-testid="dispatch-billing">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-800">Billing</h2>
            <span className="text-xs text-slate-500">
              {billing.preview.unbilledQty > 0
                ? `${fmtQty(billing.preview.unbilledQty)} not billed yet · ${fmtMoney(billing.preview.unbilledValue)}`
                : "Everything shipped is billed"}
            </span>
          </div>
          {billing.preview.lines.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-2">Item</th>
                    <th className="px-3 py-2 text-right">Shipped</th>
                    <th className="px-3 py-2 text-right">Invoiced</th>
                    <th className="px-3 py-2 text-right">On draft invoices</th>
                    <th className="px-3 py-2 text-right">Billed on the order</th>
                    <th className="px-3 py-2 text-right">Not billed</th>
                    <th className="px-3 py-2 text-right">Rate</th>
                    <th className="px-3 py-2 text-right">Value not billed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {billing.preview.lines.map((l) => (
                    <tr key={l.dispatchLineId}>
                      <td className="px-3 py-2"><span className="font-medium text-slate-800">{l.itemCode}</span> <span className="text-xs text-slate-500">{l.itemName}</span></td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmtQty(l.shipped)} <span className="text-xs text-slate-400">{l.uom}</span></td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmtQty(l.invoiced)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{l.onDrafts ? fmtQty(l.onDrafts) : "-"}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{l.billedOnOrder ? fmtQty(l.billedOnOrder) : "-"}</td>
                      <td className={`px-3 py-2 text-right tabular-nums ${l.unbilled > 0 ? "font-semibold text-amber-700" : "text-slate-400"}`}>{fmtQty(l.unbilled)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {fmtMoney(l.rate)}<span className="block text-[10px] text-slate-400">{l.rateFrom === "SALES_ORDER" ? "order rate" : "item rate"}</span>
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(l.unbilledValue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="space-y-1 border-t border-slate-100 px-4 py-3 text-xs text-slate-600">
            {billing.preview.invoices.length > 0 && (
              <p>Invoices from this challan: <DocLinks base="/invoices" docs={billing.preview.invoices} /></p>
            )}
            {billing.preview.drafts.length > 0 && (
              <p>Draft invoices to review and issue: <DocLinks base="/invoices" docs={billing.preview.drafts} /></p>
            )}
            {flags.createInvoice
              ? <p>Create invoice raises a draft for {billing.lines.length} line{billing.lines.length === 1 ? "" : "s"} still to bill; review it, then issue it from the invoice page.</p>
              : billing.notice ? <p className="text-slate-500">{billing.notice}</p> : null}
          </div>
        </section>
      )}

      <EwbPanel refType="DISPATCH" refId={d.id} user={user} />

      {transaction && (
        <BillToShiftPanel
          transactionId={transaction.id}
          currentBillToParty={transaction.billToParty}
          originalBillToParty={transaction.originalBillToParty}
          parties={shiftParties}
          shifts={transaction.billToShifts}
          canRequest={can(user.role, "jobwork-transactions", "write")}
          canConfirm={isManager(user)}
        />
      )}

      <div className="rounded-xl bg-white p-5 text-xs shadow-sm ring-1 ring-slate-200">
        <span className="font-semibold text-slate-700">Lifecycle:</span>
        <span className="text-slate-500"> DRAFT → {inspection.applies ? "INSPECTED → " : ""}DISPATCHED (stock OUT, order qty tracked) → DELIVERED · CANCEL restores stock and the order.
          Dispatch is refused when it exceeds the linked sales order or invoice (UTech guards); an invoiced challan cannot be cancelled until its invoice is cancelled or credited.</span>
      </div>

      <AuditHistory entity="DispatchChallan" id={d.id} />
    </div>
  );
}
