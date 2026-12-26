import Link from "next/link";
import { ShareLinks } from "@/components/ShareLinks";
import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid, LineTable, TotalsBox } from "@/components/DocDetail";
import { DocLink } from "@/components/DocLink";
import { AuditHistory } from "@/components/AuditHistory";
import { fmtMoney, fmtDate, fmtDateTime, fmtQty, todayISO } from "@/lib/format";
import { revisionLabel } from "@/server/api/salesFlow";
import { SalesActionBar, type BarAction } from "../../sales-orders/[id]/_kit/SalesActionBar";
import { DocStepper } from "../../sales-orders/[id]/_kit/DocStepper";
import { CreditPanel } from "../../sales-orders/[id]/_kit/CreditPanel";
import { quotationStepper } from "../../sales-orders/[id]/_kit/steps";
import { loadQuotationView } from "./data";
import { pricingTotals } from "@/components/salesDocFields";

export const dynamic = "force-dynamic";

export default async function QuotationDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("quotations");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const view = await loadQuotationView(recordId, user);
  if (!view) notFound();
  const { q, displayStatus, daysLeft, acceptedInTime, chain, flags, credit } = view;
  const rev = revisionLabel(q.revisionNo);
  const validTillText = q.validTill ? fmtDate(q.validTill) : null;
  const stepper = quotationStepper({
    status: q.status,
    displayStatus,
    requireApproval: view.requireApproval,
    customerApprovedOn: q.customerApprovedOn,
    rejectReason: q.rejectReason,
    supersededByNumber: q.supersededBy?.number ?? null,
    validTillText,
  });

  const validity = !q.validTill
    ? "No expiry"
    : acceptedInTime
      ? `${validTillText} · accepted within validity`
      : daysLeft !== null
        ? `${validTillText} · ${daysLeft === 0 ? "last day" : `${daysLeft} day${daysLeft === 1 ? "" : "s"} left`}`
        : validTillText;

  const convertAction = (extra?: Partial<BarAction>): BarAction => ({
    id: "convert",
    label: "Convert to Sales Order",
    endpoint: `/api/quotations/${q.id}/convert`,
    variant: "primary",
    credit: true,
    hidden: !flags.convert && !flags.convertBlocked,
    disabledReason: flags.convertBlocked ?? undefined,
    confirm: `Create a confirmed sales order from ${q.number}?`,
    success: "Sales order {number} created.",
    ...extra,
  });

  const actions: BarAction[] = [
    {
      id: "send", label: "Send to customer", endpoint: `/api/quotations/${q.id}/send`, variant: "primary", hidden: !flags.send,
      confirm: `Mark ${q.number} as sent to ${q.party.name}? A sent quotation can no longer be edited, only revised.`,
      success: "Marked as sent.",
    },
    {
      id: "approve", label: "Record customer approval", endpoint: `/api/quotations/${q.id}/approve`, variant: "success", hidden: !flags.approve,
      form: {
        title: `Customer approval — ${q.number}`,
        description: displayStatus === "EXPIRED"
          ? `The offer was valid till ${validTillText}. Record the approval only if the customer accepted on or before that day.`
          : "Record when and how the customer accepted the offer (their PO or e-mail reference).",
        submitLabel: "Record approval",
        fields: [
          { key: "approvedOn", label: "Approved on", type: "date", required: true, defaultValue: view.approvalBounds.defaultValue, min: view.approvalBounds.min, max: view.approvalBounds.max },
          { key: "customerRef", label: "Customer reference (PO no. / e-mail)", type: "text", maxLength: 120, defaultValue: q.customerRef ?? "", placeholder: "e.g. PO/4471/26" },
        ],
      },
      success: "Customer approval recorded.",
    },
    convertAction({ hidden: flags.convertBlocked !== null || !flags.convert }),
    {
      ...convertAction(),
      id: "convert-details",
      label: "Convert with PO / delivery date…",
      variant: "secondary",
      confirm: undefined,
      hidden: !flags.convert,
      disabledReason: undefined,
      form: {
        title: `Convert ${q.number} to a sales order`,
        description: "The order is created as confirmed, after the customer's credit check.",
        submitLabel: "Create sales order",
        fields: [
          // The approval's customer reference allows 120 characters, the PO no. 60: a longer reference is
          // not prefilled (it would be refused) — left blank, the server carries the reference over.
          { key: "customerPoNo", label: "Customer PO no.", type: "text", maxLength: 60, defaultValue: q.customerRef && q.customerRef.length <= 60 ? q.customerRef : "",
            hint: q.customerRef ? "Blank = the customer reference recorded at approval" : undefined },
          { key: "customerPoDate", label: "Customer PO date", type: "date", defaultValue: q.customerApprovedOn ? (q.customerApprovedOn.toISOString().slice(0, 10)) : "" },
          { key: "deliveryDate", label: "Promised delivery date", type: "date", min: todayISO(), hint: "On or after today" },
        ],
      },
    },
    // A blocked convert is shown disabled with the reason (expired, approval pending, item missing …).
    { ...convertAction(), id: "convert-blocked", hidden: !flags.convertBlocked },
    {
      id: "reject", label: "Reject", endpoint: `/api/quotations/${q.id}/reject`, variant: "danger", hidden: !flags.reject,
      reason: {
        key: "reason", title: `Reject ${q.number}`, label: "Why was the offer rejected?", confirmLabel: "Reject quotation",
        message: "The quotation is closed as rejected. You can still revise it later to make a new offer.",
        placeholder: "e.g. Price too high — customer ordered from another supplier",
      },
      success: "Quotation rejected.",
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader title={`Quotation ${q.number}`} subtitle={`Customer: ${q.party.name}${rev ? ` · ${rev}` : ""}`}
        actions={<div className="flex flex-wrap items-start justify-end gap-2">
          <LinkButton href={`/quotations/${q.id}/print`} label="🖨 Print" variant="secondary" />
          <ShareLinks docLabel="Quotation" number={q.number} printPath={`/quotations/${q.id}/print`} party={q.party} />
          {flags.proforma && (
            <LinkButton href={`/proforma-invoices/new?quotationId=${q.id}`} label="Create proforma invoice" variant="secondary" />
          )}
          {flags.edit && <LinkButton href={`/quotations/${q.id}/edit`} label="Edit draft" variant="secondary" />}
          {flags.revise && <LinkButton href={`/quotations/${q.id}/revise`} label="Revise" variant="secondary" />}
          <SalesActionBar backHref="/quotations" actions={actions} />
        </div>} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-5"><DocStepper model={stepper} label="Quotation progress" /></div>
        <DetailGrid items={[
          { label: "Status", value: <Badge status={displayStatus} /> },
          { label: "Revision", value: rev || "Original" },
          { label: "Date", value: fmtDate(q.date) },
          { label: "Valid till", value: <span className={displayStatus === "EXPIRED" ? "text-rose-700" : daysLeft !== null && daysLeft <= 3 ? "text-amber-700" : undefined}>{validity}</span> },
          { label: "Salesperson", value: q.salesperson?.name ?? "-" },
          { label: "Customer ref.", value: q.customerRef ?? "-" },
          { label: "Customer approved on", value: q.customerApprovedOn ? `${fmtDate(q.customerApprovedOn)}${view.approvalRecordedByName ? ` · recorded by ${view.approvalRecordedByName}` : ""}` : "-" },
          { label: "Sent", value: q.sentAt ? fmtDateTime(q.sentAt) : "-" },
          { label: "Converted to", value: <DocLink base="/sales-orders" doc={q.salesOrder} /> },
          { label: "Created", value: `${fmtDateTime(q.createdAt)}${view.createdByName ? ` · ${view.createdByName}` : ""}` },
          { label: "GSTIN", value: q.party.gstin ?? "-" },
          { label: "State", value: q.party.stateCode ? String(q.party.stateCode).padStart(2, "0") : "-" },
          ...(q.supersedes ? [{ label: "Revision of", value: <DocLink base="/quotations" doc={q.supersedes} /> }] : []),
          ...(q.supersededBy ? [{ label: "Superseded by", value: <DocLink base="/quotations" doc={q.supersededBy} /> }] : []),
          ...(q.rejectReason ? [{ label: "Reject reason", value: <span className="text-rose-700">{q.rejectReason}</span> }] : []),
        ]} />
        {q.status === "SUPERSEDED" && q.supersededBy && (
          <p className="mt-4 rounded-md bg-slate-50 px-3 py-2 text-sm text-slate-600 ring-1 ring-inset ring-slate-200">
            This revision was replaced by <Link href={`/quotations/${q.supersededBy.id}`} className="font-medium text-indigo-700 hover:underline">{q.supersededBy.number}</Link> — work on the latest revision.
          </p>
        )}
        {displayStatus === "EXPIRED" && (
          <p className="mt-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-inset ring-amber-200">
            The validity ended on {validTillText}. An expired offer can&apos;t be sent or converted{flags.revise ? " — revise it with a new validity to re-offer" : ""}.
          </p>
        )}
        <div className="mt-5">
          <LineTable
            columns={[{ label: "Item" }, { label: "Description" }, { label: "Qty", w: "10%" }, { label: "Rate", w: "12%" }, { label: "Disc %", w: "8%" }, { label: "GST %", w: "8%" }, { label: "Amount", w: "14%" }]}
            rows={q.lines.map((l) => ({
              key: l.id,
              cells: [
                l.itemId ? (l.item?.code ?? `#${l.itemId}`) : <span className="text-amber-700" title="No item linked: link one before converting">no item</span>,
                l.description, fmtQty(Number(l.qty)), fmtMoney(Number(l.rate)), Number(l.discountPct) ? String(Number(l.discountPct)) : "-", String(Number(l.gstRate)), fmtMoney(Number(l.amount)),
              ],
            }))}
          />
          {(() => {
            const pt = pricingTotals(q, q.lines);
            return <TotalsBox subtotal={pt.subtotal} cgst={Number(q.cgst)} sgst={Number(q.sgst)} igst={Number(q.igst)} total={Number(q.total)} extra={pt.extra.length ? pt.extra : undefined} />;
          })()}
        </div>
        {q.notes && <p className="mt-4 whitespace-pre-line text-sm text-slate-500">{q.notes}</p>}
        {q.terms && (
          <div className="mt-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Terms &amp; conditions</p>
            <p className="mt-1 whitespace-pre-line text-sm text-slate-600">{q.terms}</p>
          </div>
        )}
      </div>

      {credit && (
        <CreditPanel credit={credit} docLabel="This quotation" pending={flags.convert || Boolean(flags.convertBlocked)} canOverride={view.canOverride} />
      )}

      {chain.length > 1 && (
        <section className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200" aria-label="Revisions" data-testid="revision-chain">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Revisions ({chain.length})</div>
          <ol className="divide-y divide-slate-100">
            {chain.map((r) => (
              <li key={r.id} className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm ${r.current ? "bg-indigo-50/60" : ""}`}>
                <div className="flex items-center gap-2">
                  {r.current
                    ? <span className="font-semibold text-slate-900">{r.number}</span>
                    : <Link href={`/quotations/${r.id}`} className="font-medium text-indigo-700 hover:underline">{r.number}</Link>}
                  <span className="text-xs text-slate-500">{revisionLabel(r.revisionNo) || "Original"} · {fmtDate(r.date)}</span>
                  {r.current && <span className="text-xs font-medium text-indigo-700">(this one)</span>}
                </div>
                <div className="flex items-center gap-3">
                  <span className="tabular-nums text-slate-700">{fmtMoney(r.total)}</span>
                  <Badge status={r.displayStatus} />
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}

      {((view.canSeeProformas && q.proformaInvoices.length > 0) || (view.canSeeDeals && q.deals.length > 0)) && (
        <section className="rounded-xl bg-white p-4 text-sm shadow-sm ring-1 ring-slate-200" aria-label="Linked documents">
          <div className="mb-2 font-semibold text-slate-800">Linked documents</div>
          <ul className="space-y-1">
            {view.canSeeProformas && q.proformaInvoices.map((p) => (
              <li key={`pi-${p.id}`}>Proforma <Link href={`/proforma-invoices/${p.id}`} className="text-indigo-700 hover:underline">{p.number}</Link> <span className="text-xs text-slate-500">· {p.status.toLowerCase()}</span></li>
            ))}
            {view.canSeeDeals && q.deals.map((d) => (
              <li key={`deal-${d.id}`}>CRM deal <Link href={`/crm/deals/${d.id}`} className="text-indigo-700 hover:underline">{d.number}</Link> <span className="text-xs text-slate-500">· {d.name}</span></li>
            ))}
          </ul>
        </section>
      )}

      <AuditHistory entity="Quotation" id={q.id} />
    </div>
  );
}
