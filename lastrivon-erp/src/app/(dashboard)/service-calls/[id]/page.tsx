import Link from "next/link";
import { notFound } from "next/navigation";
import { CircleCheck, History, Pause, Receipt, RotateCcw, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { canOpen } from "@/lib/actionCenter";
import { fmtDate, fmtDateTime, fmtMoney, todayISO } from "@/lib/format";
import { Badge, Card, PageHeader } from "@/components/ui";
import { DocLotsSection } from "@/components/lots/DocLotsSection";
import { CallActions } from "@/components/service/CallActions";
import { SparesPanel } from "@/components/service/SparesPanel";
import { VisitPanel } from "@/components/service/VisitPanel";
import { SlaChip } from "@/components/service/SlaChip";
import { Stars } from "@/components/service/Stars";
import { StatusSteps } from "@/components/service/StatusSteps";
import {
  ROOT_CAUSE_TYPES, callSourceLabel, contractTypeLabel, fmtHours, istLocalInput, sparesChargeableFor,
} from "@/components/service/meta";
import {
  billingPreview, loadServiceCall, serviceCallTimeline, serviceCallView, serviceEngineers, serviceItems, spareStock,
} from "@/server/api/serviceCalls";
import { spareItemOptions, storeOptions } from "../_data";

export const dynamic = "force-dynamic";

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[8.5rem_1fr] gap-2 py-1.5 text-sm">
      <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">{label}</dt>
      <dd className="text-slate-800">{children ?? "-"}</dd>
    </div>
  );
}

export default async function ServiceCallPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("service-calls");
  const { id: raw } = await params;
  const id = posInt(raw);
  if (!id) notFound();
  const call = await loadServiceCall(id);
  if (!call) notFound();
  const now = new Date();
  const v = serviceCallView(call, user, now);
  const isDesk = can(user.role, "service-calls", "write");
  const [timeline, engineers, svcItems, stores, items] = await Promise.all([
    serviceCallTimeline(call),
    v.actions.assign.shown || isDesk ? serviceEngineers() : Promise.resolve([]),
    v.permissions.canBill ? serviceItems() : Promise.resolve([]),
    storeOptions(),
    v.actions.spares.shown ? spareItemOptions() : Promise.resolve([]),
  ]);
  // Stock of the call's own spares (also items deactivated since they were added) and of the pickable ones.
  const stock = await spareStock([...call.spareParts.map((p) => p.itemId), ...items.map((i) => i.id)]);
  const preview = billingPreview(call);
  const today = todayISO(now);
  const openedDay = todayISO(call.openedAt);
  const covered = Boolean(v.contract) || v.underWarranty;
  // Party and invoice pages are other modules: an Operator reads the call but neither of them, a Department Head no invoices.
  const openParty = canOpen(user.role, `/parties/${v.party.id}`);
  const openInvoice = v.invoice ? canOpen(user.role, `/invoices/${v.invoice.id}`) : false;

  return (
    <div>
      <PageHeader
        title={`Service call ${v.number}`}
        subtitle={`${v.party.name} · ${v.callTypeLabel} · logged ${fmtDateTime(v.openedAt)}`}
        actions={
          <CallActions
            call={{
              id: v.id, number: v.number, status: v.status, callTypeLabel: v.callTypeLabel, partyName: v.party.name, contactName: v.contactName,
              assignedToId: v.assignedTo?.id ?? null, assignedToName: v.assignedTo?.name ?? null, isChargeable: v.isChargeable,
              serviceCharge: v.serviceCharge, rootCauseRequired: (ROOT_CAUSE_TYPES as readonly string[]).includes(v.callType),
              openedLocal: istLocalInput(v.openedAt),
            }}
            actions={v.actions}
            engineers={engineers}
            billing={{
              labour: preview.labour, spares: preview.spares, total: preview.total, hours: preview.hours, visits: preview.visits,
              unissued: preview.unissued, unpriced: preview.unpriced, labourDescription: preview.labourDescription,
              lines: preview.spareLines.map((s) => ({ key: `s${s.id}`, label: `${s.itemCode} · ${s.itemName}`, qty: s.qty, rate: s.rate, amount: s.amount, gstRate: s.gstRate })),
            }}
            serviceItems={svcItems}
            today={today}
            nowLocal={istLocalInput(now)}
            canWrite={isDesk}
          />
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <StatusSteps status={v.status} reason={v.status === "ON_HOLD" ? v.holdReason : v.cancelReason} />
        <span className="ml-auto flex flex-wrap items-center gap-2">
          <Badge status={v.priority} label={`${v.priority.toLowerCase()} priority`} />
          <SlaChip state={v.sla.state} label={v.sla.label} />
        </span>
      </div>

      <div className="mb-4 space-y-2">
        {v.sla.state === "BREACHED" && (
          <p className="flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200" role="status">
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" /> SLA breached — it was due {fmtDateTime(v.slaDueAt)} ({v.sla.label.toLowerCase()}).{!v.assignedTo ? " No engineer is assigned yet." : ""}
          </p>
        )}
        {v.status === "ON_HOLD" && v.holdReason && (
          <p className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200"><Pause className="h-4 w-4 shrink-0" aria-hidden="true" /> On hold: {v.holdReason}</p>
        )}
        {v.status === "REOPENED" && (
          <p className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200"><RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" /> Reopened — the reason and the earlier resolution are in the problem history below.</p>
        )}
        {(v.status === "RESOLVED" || v.status === "CLOSED") && v.invoice && v.invoice.status !== "CANCELLED" && (
          <p className="flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-emerald-200">
            <Receipt className="h-4 w-4 shrink-0" aria-hidden="true" /> Billed on {openInvoice ? <Link href={`/invoices/${v.invoice.id}`} className="font-medium underline">{v.invoice.number}</Link> : <span className="font-medium">{v.invoice.number}</span>} ({v.invoice.status.replace(/_/g, " ").toLowerCase()}, {fmtMoney(v.invoice.total)} incl. GST).
          </p>
        )}
        {v.status === "RESOLVED" && !v.state.billed && v.totals.billing.total > 0 && (
          <p className="flex items-center gap-2 rounded-lg bg-indigo-50 px-3 py-2 text-sm text-indigo-800 ring-1 ring-indigo-200">
            <Receipt className="h-4 w-4 shrink-0" aria-hidden="true" /> Ready to bill {fmtMoney(v.totals.billing.total)} + GST{v.permissions.canBill ? " — use “Bill service”, then close the call with the customer's sign-off." : "."}
          </p>
        )}
        {v.invoice?.status === "CANCELLED" && (
          <p className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700 ring-1 ring-slate-200"><Receipt className="h-4 w-4 shrink-0" aria-hidden="true" /> Invoice {v.invoice.number} was cancelled — the call can be billed again.</p>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card title="Problem and resolution">
            <p className="whitespace-pre-line text-sm text-slate-800">{v.issue}</p>
            {(v.resolution || v.rootCause) && (
              <div className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm ring-1 ring-emerald-200">
                <p className="flex items-center gap-1.5 font-semibold text-emerald-800"><CircleCheck className="h-4 w-4" aria-hidden="true" /> Resolved {v.resolvedAt ? fmtDateTime(v.resolvedAt) : ""}{v.resolutionHours !== null ? ` · ${fmtHours(v.resolutionHours)} after logging` : ""}</p>
                {v.resolution && <p className="mt-1 whitespace-pre-line text-slate-800">{v.resolution}</p>}
                {v.rootCause && <p className="mt-1 text-slate-700"><span className="font-medium">Root cause:</span> {v.rootCause}</p>}
              </div>
            )}
            {v.status === "CLOSED" && (
              <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg bg-slate-50 p-3 text-sm ring-1 ring-slate-200">
                <span>Signed off by <b className="font-medium">{v.customerSignOffName}</b> on {fmtDateTime(v.closedAt)}</span>
                <Stars value={v.rating} />
                {v.feedback && <span className="w-full text-slate-600">“{v.feedback}”</span>}
              </div>
            )}
          </Card>

          <Card title={`Visits${v.visits.length ? ` (${v.visits.length})` : ""}`}>
            <VisitPanel
              callId={v.id} visits={v.visits} canLog={v.actions.visit.shown && !v.actions.visit.reason} blockedReason={v.actions.visit.reason}
              isDesk={isDesk} engineers={engineers} defaultEngineerId={v.assignedTo?.id ?? null} today={today} openedDay={openedDay}
            />
          </Card>

          <Card title={`Spare parts${v.spares.length ? ` (${v.spares.length})` : ""}`}>
            <SparesPanel
              callId={v.id} callNumber={v.number} spares={v.spares} canEdit={v.actions.spares.shown} isDesk={isDesk}
              billed={v.state.billed} invoiceNumber={v.invoice?.number ?? null}
              defaultChargeable={!v.state.billed && sparesChargeableFor({ underWarranty: v.underWarranty, contractType: v.contract?.contractType ?? null })}
              items={items} stores={stores} stock={stock} today={today} openedDay={openedDay} lotsToAllocate={v.lotsToAllocate}
            />
          </Card>

          {/* Lots / serials the issued tracked spares drew from (renders nothing without tracked lines). */}
          <DocLotsSection refType="SERVICE" refId={call.id} user={user} />
        </div>

        <div className="space-y-4">
          <Card title="Call details">
            <dl className="divide-y divide-slate-100">
              <Row label="Customer">{openParty ? <Link href={`/parties/${v.party.id}`} className="font-medium text-indigo-700 hover:underline">{v.party.name}</Link> : <span className="font-medium">{v.party.name}</span>}<span className="block text-xs text-slate-500">{v.party.code}{v.party.gstin ? ` · ${v.party.gstin}` : ""}</span></Row>
              <Row label="Contact">{[v.contactName, v.contactPhone].filter(Boolean).join(" · ") || "-"}</Row>
              <Row label="Site"><span className="whitespace-pre-line">{v.siteAddress ?? "-"}</span></Row>
              <Row label="Received by">{callSourceLabel(v.source)}</Row>
              <Row label="Product">{v.item ? `${v.item.code} · ${v.item.name}` : "-"}</Row>
              <Row label="Serial">
                {v.serialNo ?? "-"}
                {v.serial && (
                  <span className="block text-xs text-slate-500">
                    {v.serial.status.replace(/_/g, " ").toLowerCase()}{v.serial.warrantyUntil ? ` · warranty until ${fmtDate(v.serial.warrantyUntil)}` : ""}
                    {v.serial.holder && !v.serial.holderIsCustomer ? ` · supplied to ${v.serial.holder}` : ""}
                    {" · "}<Link href={`/lots/trace?serialId=${v.serial.id}`} className="text-indigo-700 hover:underline">trace</Link>
                  </span>
                )}
              </Row>
              <Row label="Cover">
                <span className={`inline-flex items-center gap-1 ${covered ? "text-emerald-700" : "text-amber-700"}`}>
                  {covered ? <ShieldCheck className="h-4 w-4" aria-hidden="true" /> : <ShieldAlert className="h-4 w-4" aria-hidden="true" />}
                  {v.contract
                    ? <Link href={`/service-calls/contracts/${v.contract.id}`} className="font-medium hover:underline">{v.contract.number}</Link>
                    : v.underWarranty ? "Serial under warranty" : "No cover"}
                </span>
                {v.contract && <span className="block text-xs text-slate-500">{contractTypeLabel(v.contract.contractType)} · until {fmtDate(v.contract.end)}</span>}
              </Row>
              <Row label="Engineer">{v.assignedTo ? <>{v.assignedTo.name}<span className="block text-xs text-slate-500">since {fmtDateTime(v.assignedAt)}</span></> : <span className="text-amber-700">Not assigned</span>}</Row>
              <Row label="SLA due">{v.slaDueAt ? fmtDateTime(v.slaDueAt) : "-"}</Row>
              {v.status === "CANCELLED" && <Row label="Cancelled">{v.cancelReason}</Row>}
            </dl>
          </Card>

          <Card title="Charges">
            <dl className="divide-y divide-slate-100">
              <Row label="Service charge">{v.isChargeable ? fmtMoney(v.totals.billing.labour) : <span className="text-emerald-700">No charge</span>}</Row>
              <Row label="Spares billed">{fmtMoney(v.totals.billing.spares)}<span className="block text-xs text-slate-500">{v.totals.billing.chargeableSpares} chargeable line(s)</span></Row>
              <Row label="Total">{<b className="font-semibold">{fmtMoney(v.totals.billing.total)}</b>} <span className="text-xs text-slate-500">+ GST</span></Row>
              <Row label="Time on site">{v.totals.hours ? `${v.totals.hours} h over ${v.totals.visits} visit(s)` : `${v.totals.visits} visit(s)`}</Row>
              <Row label="Invoice">{v.invoice ? (openInvoice ? <Link href={`/invoices/${v.invoice.id}`} className="font-medium text-indigo-700 hover:underline">{v.invoice.number}</Link> : <span className="font-medium">{v.invoice.number}</span>) : "-"}{v.invoice && <span className="ml-1"><Badge status={v.invoice.status} /></span>}</Row>
            </dl>
          </Card>

          <Card title="Timeline">
            {timeline.length === 0 ? <p className="text-sm text-slate-500">No history yet.</p> : (
              <ol className="relative space-y-3 border-l border-slate-200 pl-4">
                {timeline.map((e) => (
                  <li key={e.key} className="text-sm">
                    <span className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full bg-white ring-2 ring-indigo-300" aria-hidden="true" />
                    <p className="font-medium text-slate-800">{e.label}</p>
                    <p className="text-xs text-slate-500">{fmtDateTime(e.at)}{e.by ? ` · ${e.by}` : ""}</p>
                    {e.detail && <p className="mt-0.5 whitespace-pre-line text-xs text-slate-600">{e.detail}</p>}
                  </li>
                ))}
              </ol>
            )}
            <p className="mt-3 flex items-center gap-1 text-[11px] text-slate-400"><History className="h-3 w-3" aria-hidden="true" /> From the audit log and the visit records</p>
          </Card>
        </div>
      </div>
    </div>
  );
}
