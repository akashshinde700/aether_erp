import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft, FilePlus2 } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { fmtDate, todayISO } from "@/lib/format";
import { Badge, Card, PageHeader } from "@/components/ui";
import { RFQ_SUPPLIER_STATUS_LABELS, dayKey, rfqAllows, rfqStatusPhrase } from "@/lib/rfq";
import { loadRfq } from "@/server/api/rfqs";
import { QuoteForm } from "@/components/rfq/QuoteForm";
import { blankQuoteValues, quoteFormLines } from "@/components/rfq/quoteFormData";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function NewSupplierQuotePage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePageAccess("rfqs", "write");
  const { id: raw } = await params;
  const sp = await searchParams;
  const id = posInt(raw);
  if (!id) notFound();
  const rfq = await loadRfq(id);
  if (!rfq) notFound();
  const today = todayISO();
  const back = <Link href={`/rfqs/${rfq.id}`} className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700"><ArrowLeft className="h-3.5 w-3.5" />RFQ {rfq.number}</Link>;

  if (!rfqAllows(rfq.status, "quote")) {
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        {back}
        <Card>
          <p className="text-sm text-slate-700">
            Quotes can only be recorded while the RFQ is open (sent or quoted). {rfq.number} is <b>{rfqStatusPhrase(rfq.status)}</b>.
            {rfq.status === "DRAFT" && " Mark it as sent first."}
          </p>
        </Card>
      </div>
    );
  }

  const supplierId = posInt(first(sp.supplierId));
  const supplier = supplierId ? rfq.suppliers.find((s) => s.partyId === supplierId) : undefined;
  if (supplier) {
    const existing = rfq.quotes.find((q) => q.partyId === supplier.partyId);
    if (existing) redirect(`/rfqs/${rfq.id}/quotes/${existing.id}?edit=1`);
  }

  if (!supplier) {
    const waiting = rfq.suppliers.filter((s) => !rfq.quotes.some((q) => q.partyId === s.partyId));
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        {back}
        <PageHeader title="Record a supplier quote" subtitle={`Which supplier's quote for ${rfq.number} are you entering?`} />
        {supplierId && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">That supplier is not invited to this RFQ — invite them on the RFQ page first.</p>}
        <Card>
          {waiting.length === 0 ? (
            <p className="text-sm text-slate-600">Every invited supplier has quoted. Revise a quote from the RFQ page, or invite another supplier.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {waiting.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div>
                    <div className="text-sm font-medium text-slate-800">{s.party.name}</div>
                    <div className="text-[11px] text-slate-500">{[s.party.code, s.contactEmail ?? s.party.email, s.sentAt ? `sent ${fmtDate(s.sentAt)}` : "not sent yet"].filter(Boolean).join(" · ")}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge status={s.status} label={RFQ_SUPPLIER_STATUS_LABELS[s.status]} />
                    <Link href={`/rfqs/${rfq.id}/quotes/new?supplierId=${s.partyId}`} className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700">
                      <FilePlus2 className="h-3.5 w-3.5" />Enter quote
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    );
  }

  const company = await prisma.company.findFirst({ select: { stateCode: true } });
  const lines = quoteFormLines(rfq.lines);
  const interState = Boolean(company?.stateCode && supplier.party.stateCode && company.stateCode !== supplier.party.stateCode);

  return (
    <div className="mx-auto max-w-5xl space-y-3">
      {back}
      <PageHeader title={`Record quote — ${supplier.party.name}`}
        subtitle={`Against ${rfq.number}${rfq.dueDate ? `, due ${fmtDate(rfq.dueDate)}` : ""}${supplier.status === "DECLINED" ? " · this supplier was marked declined; recording a quote reopens them" : ""}`} />
      <QuoteForm
        rfqId={rfq.id}
        rfqDate={dayKey(rfq.date) ?? today}
        partyId={supplier.partyId}
        partyName={supplier.party.name}
        lines={lines}
        initial={blankQuoteValues(lines, today)}
        today={today}
        interState={interState}
      />
    </div>
  );
}
