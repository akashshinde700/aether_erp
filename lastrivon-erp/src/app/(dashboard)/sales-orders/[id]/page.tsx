import Link from "next/link";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocLink, DocLinks } from "@/components/DocLink";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtMoney, fmtDate, fmtQty } from "@/lib/format";
import { SalesActionBar, type BarAction } from "./_kit/SalesActionBar";
import { DocStepper } from "./_kit/DocStepper";
import { CreditPanel } from "./_kit/CreditPanel";
import { salesOrderStepper } from "./_kit/steps";
import { loadSalesOrderView } from "./data";
import { ShareLinks } from "@/components/ShareLinks";
import { pricingTotals, shipToText } from "@/components/salesDocFields";

export const dynamic = "force-dynamic";

const STATE_LABEL: Record<string, string> = {
  PENDING: "Pending",
  PARTIALLY_DISPATCHED: "Partly dispatched",
  DISPATCHED: "Dispatched",
  INVOICED: "Invoiced",
  COMPLETED: "Completed",
};

export default async function SalesOrderDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("sales-orders");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const view = await loadSalesOrderView(recordId, user);
  if (!view) notFound();
  const { o, fulfilment, flags, credit } = view;
  const stepper = salesOrderStepper({ status: o.status, closedAt: o.closedAt, closedText: o.closedAt ? fmtDate(o.closedAt) : null });

  const actions: BarAction[] = [
    {
      id: "confirm", label: "Confirm", endpoint: `/api/sales-orders/${o.id}/confirm`, variant: "primary", hidden: !flags.confirm,
      confirm: `Confirm ${o.number}? The customer's credit limit is checked first.`, credit: true, success: "Order confirmed.",
    },
    { id: "process", label: "Start Processing", endpoint: `/api/sales-orders/${o.id}/process`, hidden: !flags.process },
    {
      id: "close", label: "Close order", endpoint: `/api/sales-orders/${o.id}/close`, variant: "danger",
      hidden: !flags.close && !flags.closeBlocked, disabledReason: flags.closeBlocked ?? undefined,
      reason: {
        key: "reason", title: `Close ${o.number}`, label: "Why is the order closed short?", confirmLabel: "Close order",
        message: `The order is marked completed${view.pendingGoodsQty > 0 ? ` with ${fmtQty(view.pendingGoodsQty)} still undelivered` : ""}: open back orders are cancelled and its stock reservations released. What was dispatched can still be invoiced.`,
        placeholder: "e.g. Customer cancelled the balance quantity",
      },
      success: "Order closed.",
    },
  ];

  const f = fulfilment;
  const goods = o.lines.filter((l) => l.item.type !== "SERVICE");

  return (
    <div className="space-y-5">
      <PageHeader title={`Sales Order ${o.number}`} subtitle={`Customer: ${o.party.name}`}
        actions={<div className="flex flex-wrap items-start justify-end gap-2">
          <LinkButton href={`/sales-orders/${o.id}/print`} label="🖨 Print" variant="secondary" />
          <ShareLinks docLabel="Order acknowledgement" number={o.number} printPath={`/sales-orders/${o.id}/print`} party={o.party} />
          {/* One click → pre-filled invoice (party, notes, every line). */}
          {flags.createInvoice && <LinkButton href={`/invoices/new?salesOrderId=${o.id}`} label="Create Invoice" variant="secondary" />}
          {flags.createDispatch && <LinkButton href={`/dispatch/new?salesOrderId=${o.id}`} label="Create dispatch" variant="secondary" />}
          {flags.deliveryChallan && <LinkButton href={`/delivery-challans/new?salesOrderId=${o.id}`} label="Delivery challan" variant="secondary" />}
          {flags.proforma && <LinkButton href={`/proforma-invoices/new?salesOrderId=${o.id}`} label="Create proforma invoice" variant="secondary" />}
          {flags.advance && (
            <LinkButton href={`/advances/new?direction=RECEIVED&partyId=${o.partyId}&salesOrderId=${o.id}`} label="Receive advance" variant="secondary" />
          )}
          {flags.project && <LinkButton href={`/pm/projects/new?salesOrderId=${o.id}&partyId=${o.partyId}`} label="Create project" variant="secondary" />}
          <SalesActionBar backHref="/sales-orders" actions={actions} />
        </div>} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-5"><DocStepper model={stepper} label="Sales order progress" /></div>
        <DetailGrid items={[
          { label: "Status", value: <Badge status={o.status} /> },
          { label: "Date", value: fmtDate(o.date) },
          { label: "Customer PO", value: o.customerPoNo ? `${o.customerPoNo}${o.customerPoDate ? ` · ${fmtDate(o.customerPoDate)}` : ""}` : "-" },
          {
            label: "Delivery date",
            value: o.deliveryDate
              ? <span className={view.deliveryOverdue ? "font-semibold text-rose-700" : undefined}>{fmtDate(o.deliveryDate)}{view.deliveryOverdue ? " · overdue" : ""}</span>
              : "-",
          },
          { label: "Salesperson", value: o.salesperson?.name ?? "-" },
          { label: "From quotation", value: <DocLink base="/quotations" doc={o.quotation} /> },
          { label: "GSTIN", value: o.party.gstin ?? "-" },
          { label: "State", value: o.party.stateCode ? String(o.party.stateCode).padStart(2, "0") : "-" },
          { label: "Ship to", value: shipToText(o.shipToAddress) },
          { label: "Invoices", value: <DocLinks base="/invoices" docs={o.invoices} /> },
          { label: "Dispatches", value: <DocLinks base="/dispatch" docs={o.dispatches} /> },
          ...(view.canSeeDeliveryChallans && o.deliveryChallans.length ? [{ label: "Delivery challans", value: <DocLinks base="/delivery-challans" docs={o.deliveryChallans} /> }] : []),
          ...(view.openBackOrders ? [{ label: "Open back orders", value: <Link href="/back-orders" className="text-indigo-700 hover:underline">{view.openBackOrders}</Link> }] : []),
          ...(view.canSeeProjects && o.projects.length ? [{
            label: "Projects",
            value: <>{o.projects.map((p, i) => <span key={p.id}>{i > 0 && ", "}<Link href={`/pm/projects/${p.id}`} className="text-indigo-700 hover:underline">{p.code}</Link></span>)}</>,
          }] : []),
          ...(o.closedAt ? [{ label: "Closed", value: `${fmtDate(o.closedAt)}${o.closeReason ? ` · ${o.closeReason}` : ""}` }] : []),
        ]} />
        <div className="mt-5">
          <LineTable
            columns={[{ label: "Item" }, { label: "Description" }, { label: "Qty", w: "10%" }, { label: "Dispatched", w: "12%" }, { label: "Rate", w: "12%" }, { label: "Disc %", w: "8%" }, { label: "GST %", w: "8%" }, { label: "Amount", w: "14%" }]}
            rows={o.lines.map((l) => ({
              key: l.id,
              cells: [l.item?.code ?? `#${l.itemId}`, l.description, fmtQty(Number(l.qty)), fmtQty(Number(l.qtyDispatched)), fmtMoney(Number(l.rate)), Number(l.discountPct) ? String(Number(l.discountPct)) : "-", String(Number(l.gstRate)), fmtMoney(Number(l.amount))],
            }))}
          />
          {(() => {
            // The order's subtotal is stored net of its header discount; the totals rebuild it from the lines.
            const pt = pricingTotals(o, o.lines);
            return <TotalsBox subtotal={pt.subtotal} cgst={Number(o.cgst)} sgst={Number(o.sgst)} igst={Number(o.igst)} total={Number(o.total)} extra={pt.extra.length ? pt.extra : undefined} />;
          })()}
        </div>
        {o.notes && <p className="mt-4 whitespace-pre-line text-sm text-slate-500">{o.notes}</p>}
        {o.terms && (
          <div className="mt-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Terms &amp; conditions</p>
            <p className="mt-1 whitespace-pre-line text-sm text-slate-600">{o.terms}</p>
          </div>
        )}
      </div>

      {credit && (
        <CreditPanel
          credit={credit}
          docLabel={view.creditBasis === "ORDER_TOTAL" ? "This order" : "Still to invoice here"}
          pending={o.status === "DRAFT"}
          canOverride={view.canOverride}
          override={view.override}
        />
      )}
      {!credit && view.override && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-inset ring-amber-200" data-testid="credit-override-note">
          Credit limit overridden{view.override.byName ? ` by ${view.override.byName}` : ""}: {view.override.reason}
        </p>
      )}

      {f && f.lines.length > 0 && o.status !== "DRAFT" && (
        <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label="Fulfilment" data-testid="so-fulfilment">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-800">Fulfilment</h2>
            <span className="text-xs text-slate-500">
              {fmtQty(f.totals.dispatched)} of {fmtQty(f.totals.ordered)} dispatched · {fmtQty(f.totals.invoiced)} invoiced
              {f.totals.onDrafts > 0 ? ` · ${fmtQty(f.totals.onDrafts)} on draft challans` : ""}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Item</th>
                  <th className="px-3 py-2 text-right">Ordered</th>
                  <th className="px-3 py-2 text-right">Produced</th>
                  <th className="px-3 py-2 text-right">QC approved</th>
                  <th className="px-3 py-2 text-right">Reserved</th>
                  <th className="px-3 py-2 text-right">Dispatched</th>
                  <th className="px-3 py-2 text-right">On drafts</th>
                  <th className="px-3 py-2 text-right">Invoiced</th>
                  <th className="px-3 py-2 text-right">Pending</th>
                  <th className="px-3 py-2">State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {f.lines.map((l) => (
                  <tr key={l.lineId} className="hover:bg-slate-50/60">
                    <td className="px-3 py-2"><span className="font-medium text-slate-800">{l.itemCode}</span> <span className="text-xs text-slate-500">{l.itemName}</span></td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtQty(l.ordered)} <span className="text-xs text-slate-400">{l.uom}</span></td>
                    <td className="px-3 py-2 text-right tabular-nums">{l.produced ? fmtQty(l.produced) : "-"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{l.qcApproved ? fmtQty(l.qcApproved) : "-"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{l.reserved ? fmtQty(l.reserved) : "-"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtQty(l.dispatched)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{l.onDrafts ? fmtQty(l.onDrafts) : "-"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtQty(l.invoiced)}</td>
                    <td className={`px-3 py-2 text-right tabular-nums ${l.pending > 0 ? "font-semibold text-amber-700" : "text-slate-400"}`}>{fmtQty(l.pending)}</td>
                    <td className="px-3 py-2"><Badge status={l.state} label={STATE_LABEL[l.state] ?? l.state} /></td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="bg-slate-50 text-sm font-semibold text-slate-700">
                  <td className="px-3 py-2">Total</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(f.totals.ordered)}</td>
                  <td className="px-3 py-2" colSpan={3} />
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(f.totals.dispatched)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(f.totals.onDrafts)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(f.totals.invoiced)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtQty(f.totals.pending)}</td>
                  <td className="px-3 py-2" />
                </tr>
              </tfoot>
            </table>
          </div>
          {flags.createDispatch && goods.length > 0 && (
            <div className="border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
              {fmtQty(view.pendingGoodsQty)} still to ship — <Link href={`/dispatch/new?salesOrderId=${o.id}`} className="font-medium text-indigo-700 hover:underline">create a dispatch challan</Link>
              {view.draftDispatch ? <> (draft <Link href={`/dispatch/${view.draftDispatch.id}`} className="text-indigo-700 hover:underline">{view.draftDispatch.number}</Link> is open)</> : null}.
            </div>
          )}
        </section>
      )}

      {view.canSeeAdvances && (view.advances.length > 0 || flags.advance) && (
        <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label="Advances" data-testid="so-advances">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <h2 className="text-sm font-semibold text-slate-800">Advances</h2>
            {flags.advance && (
              <Link href={`/advances/new?direction=RECEIVED&partyId=${o.partyId}&salesOrderId=${o.id}`} className="text-xs font-medium text-indigo-700 hover:underline">Receive advance</Link>
            )}
          </div>
          {view.advances.length === 0 ? (
            <p className="px-4 py-4 text-sm text-slate-400">No advance received against this order yet.</p>
          ) : (
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2">Advance</th><th className="px-3 py-2">Date</th>
                  <th className="px-3 py-2 text-right">Amount</th><th className="px-3 py-2 text-right">Balance</th><th className="px-3 py-2">State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {view.advances.map((a) => (
                  <tr key={a.id}>
                    <td className="px-3 py-2"><Link href={`/advances/${a.id}`} className="font-medium text-indigo-700 hover:underline">{a.number}</Link></td>
                    <td className="px-3 py-2">{fmtDate(a.date)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(a.amount)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(a.balance)}</td>
                    <td className="px-3 py-2"><Badge status={a.status} /></td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="bg-slate-50 font-semibold text-slate-700">
                  <td className="px-3 py-2" colSpan={2}>Total</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(view.advances.reduce((s, a) => s + a.amount, 0))}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmtMoney(view.advances.reduce((s, a) => s + a.balance, 0))}</td>
                  <td className="px-3 py-2" />
                </tr>
              </tfoot>
            </table>
          )}
        </section>
      )}

      {view.canSeeProjects && o.projects.length > 0 && (
        <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label="Projects">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Projects</div>
          <ul className="divide-y divide-slate-100">
            {o.projects.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                <span><Link href={`/pm/projects/${p.id}`} className="font-medium text-indigo-700 hover:underline">{p.code}</Link> <span className="text-slate-600">{p.name}</span></span>
                <Badge status={p.status} />
              </li>
            ))}
          </ul>
        </section>
      )}

      <AuditHistory entity="SalesOrder" id={o.id} />
    </div>
  );
}
