import Link from "next/link";
import { prisma } from "@/lib/db";
import { fmtDate, todayISO } from "@/lib/format";
import { LinkButton, PageHeader } from "@/components/ui";
import { dispatchInvoiceDraft } from "@/server/api/dispatchBilling";
import { DispatchInvoiceForm } from "./DispatchInvoiceForm";

/**
 * Round 3 · B9b: /invoices/new?dispatchId= — a sales invoice for what a dispatched challan has left
 * to bill (shipped − invoiced − on draft invoices, capped by the sales order), at the order line's
 * rate and GST (else the item's). A jobwork challan bills its transaction's Bill To party.
 */
export async function InvoiceFromDispatch({ dispatchId }: { dispatchId: number }) {
  const draft = await dispatchInvoiceDraft(dispatchId);
  if (!draft) {
    return (
      <div className="space-y-5">
        <PageHeader title="New Sales Invoice" subtitle="From a dispatch challan" />
        <Notice title="Dispatch challan not found" text="The link may be out of date — pick the challan from the dispatch list.">
          <LinkButton href="/dispatch" label="Open dispatch challans" variant="secondary" />
          <LinkButton href="/invoices/new" label="New invoice without a challan" variant="secondary" />
        </Notice>
      </div>
    );
  }
  const p = draft.preview;
  let billTo = { id: p.partyId, name: p.partyName };
  if (p.transactionId && p.jobcardId) {
    const tr = await prisma.jobworkTransaction.findUnique({
      where: { id: p.transactionId },
      select: { billToParty: { select: { id: true, name: true } } },
    });
    if (tr?.billToParty) billTo = tr.billToParty;
  }
  const subtitle = `${p.number} · ${fmtDate(p.date)} · shipped to ${p.partyName}${p.salesOrderNumber ? ` · against ${p.salesOrderNumber}` : ""}`;
  const others = [...p.invoices.map((i) => ({ ...i, draft: false })), ...p.drafts.map((d) => ({ ...d, status: "DRAFT", draft: true }))];

  return (
    <div className="space-y-5">
      <PageHeader
        title="New Sales Invoice"
        subtitle={`Pre-filled from dispatch challan ${subtitle} — review quantities and rates, save the draft, then issue it`}
        actions={<LinkButton href={`/dispatch/${p.id}`} label={`Back to ${p.number}`} variant="secondary" />}
      />
      {others.length > 0 && (
        <p className="rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200">
          Already raised from this challan:{" "}
          {others.map((o, i) => (
            <span key={o.id}>
              {i > 0 && ", "}
              <Link href={`/invoices/${o.id}`} className="font-medium text-indigo-700 hover:underline">{o.number}</Link>
              {o.draft ? " (draft)" : ""}
            </span>
          ))}
        </p>
      )}
      {draft.lines.length === 0 ? (
        <Notice title={p.blocked ? "This challan cannot be billed here" : "Nothing left to bill"} text={draft.notice ?? `Everything on ${p.number} is already invoiced.`}>
          <LinkButton href={`/dispatch/${p.id}`} label={`Open ${p.number}`} variant="secondary" />
          {p.drafts[0] && <LinkButton href={`/invoices/${p.drafts[0].id}`} label={`Open draft ${p.drafts[0].number}`} />}
          <LinkButton href="/reports/dispatch-unbilled" label="Dispatched, not billed" variant="secondary" />
        </Notice>
      ) : (
        <DispatchInvoiceForm
          dispatchId={p.id}
          dispatchNumber={p.number}
          partyId={billTo.id}
          partyName={billTo.name}
          salesOrderId={p.salesOrderId}
          transactionId={p.transactionId}
          jobcardId={p.jobcardId}
          defaultDate={todayISO()}
          defaultNotes={`Against dispatch challan ${p.number}${p.salesOrderNumber ? ` (${p.salesOrderNumber})` : ""}`}
          lines={draft.lines.map((l) => {
            const pos = p.lines.find((x) => x.dispatchLineId === l.dispatchLineId);
            return {
              ...l,
              shipped: pos?.shipped ?? l.qty,
              invoiced: pos?.invoiced ?? 0,
              onDrafts: pos?.onDrafts ?? 0,
            };
          })}
        />
      )}
    </div>
  );
}

function Notice({ title, text, children }: { title: string; text: string; children?: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-white p-8 text-center shadow-sm ring-1 ring-slate-200">
      <p className="text-sm font-medium text-slate-800">{title}</p>
      <p className="mt-1 text-sm text-slate-500">{text}</p>
      {children && <div className="mt-4 flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  );
}
