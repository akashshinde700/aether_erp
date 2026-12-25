import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Trophy } from "lucide-react";
import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { can } from "@/lib/permissions";
import { posInt } from "@/lib/api";
import { fmtDate, todayISO } from "@/lib/format";
import { Badge, Card, PageHeader } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { QUOTE_STATUS_LABELS, dayKey, inr, isExpired, isManuallyRejected, priceQuote, rfqAllows, rfqStatusPhrase } from "@/lib/rfq";
import { getSupplierQuote } from "@/server/api/rfqs";
import { QuoteForm } from "@/components/rfq/QuoteForm";
import { QuoteActions } from "@/components/rfq/QuoteActions";
import { quoteFormLines, quoteValuesOf } from "@/components/rfq/quoteFormData";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function SupplierQuotePage({ params, searchParams }: {
  params: Promise<{ id: string; quoteId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requirePageAccess("rfqs");
  const { id: rawId, quoteId: rawQuote } = await params;
  const sp = await searchParams;
  const id = posInt(rawId);
  const quoteId = posInt(rawQuote);
  if (!id || !quoteId) notFound();
  const quote = await getSupplierQuote(quoteId);
  if (!quote || quote.rfqId !== id) notFound();
  const rfq = quote.rfq;
  const today = todayISO();
  const canWrite = can(user.role, "rfqs", "write");
  const rfqOpen = rfqAllows(rfq.status, "quote");
  const company = await prisma.company.findFirst({ select: { stateCode: true } });
  const interState = Boolean(company?.stateCode && quote.party.stateCode && company.stateCode !== quote.party.stateCode);
  const formLines = quoteFormLines(rfq.lines);
  const back = <Link href={`/rfqs/${rfq.id}`} className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700"><ArrowLeft className="h-3.5 w-3.5" />RFQ {rfq.number}</Link>;

  if (first(sp.edit) === "1" && canWrite && rfqOpen) {
    return (
      <div className="mx-auto max-w-5xl space-y-3">
        {back}
        <PageHeader title={`Revise ${quote.number} — ${quote.party.name}`} subtitle="Saving replaces the quoted lines; the comparison updates at once" />
        <QuoteForm
          rfqId={rfq.id}
          rfqDate={dayKey(rfq.date) ?? today}
          partyId={quote.partyId}
          partyName={quote.party.name}
          quoteId={quote.id}
          version={quote.updatedAt.toISOString()}
          lines={formLines}
          initial={quoteValuesOf(quote, formLines)}
          today={today}
          interState={interState}
        />
      </div>
    );
  }

  const priced = priceQuote(
    quote.lines.map((l) => {
      const rl = rfq.lines.find((x) => x.id === l.rfqLineId);
      return { key: l.rfqLineId, qty: l.qty === null ? Number(rl?.qty ?? 0) : Number(l.qty), rate: Number(l.rate), discountPct: Number(l.discountPct), gstRate: Number(l.gstRate) };
    }),
    Number(quote.freight),
    Number(quote.otherCharges),
  );
  const expired = isExpired(dayKey(quote.validUntil), today) && rfqOpen;
  const statusTone = quote.status === "AWARDED" ? "ACCEPTED" : quote.status === "PARTIALLY_AWARDED" ? "PARTIAL_RECEIVED" : quote.status;

  return (
    <div className="space-y-4">
      {back}
      <PageHeader
        title={`${quote.number} — ${quote.party.name}`}
        subtitle={`Supplier quote against ${rfq.number} (${rfqStatusPhrase(rfq.status)})`}
        actions={<Badge status={statusTone} label={QUOTE_STATUS_LABELS[quote.status]} />}
      />
      <QuoteActions rfqId={rfq.id} quoteId={quote.id} number={quote.number} partyName={quote.party.name} status={quote.status}
        manuallyRejected={isManuallyRejected(quote)} rfqOpen={rfqOpen} canWrite={canWrite} />
      {quote.rejectionReason && (
        <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 ring-1 ring-rose-200">{quote.rejectionReason}</p>
      )}
      {expired && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-amber-200">This quote expired on {fmtDate(quote.validUntil)} — it is not ranked or awarded until the supplier revalidates it (revise the validity date).</p>
      )}

      <Card>
        <DetailGrid items={[
          { label: "Supplier", value: <Link href={`/parties/${quote.party.id}`} className="text-indigo-700 hover:underline">{quote.party.name}</Link> },
          { label: "Supplier's ref.", value: quote.quoteRef ?? "—" },
          { label: "Quote date", value: fmtDate(quote.quoteDate) },
          { label: "Valid until", value: quote.validUntil ? fmtDate(quote.validUntil) : "—" },
          { label: "Delivery", value: quote.deliveryDays !== null ? `${quote.deliveryDays} days from PO` : "—" },
          { label: "Payment terms", value: quote.paymentTerms ?? "—" },
          { label: "Delivery terms", value: quote.deliveryTerms ?? "—" },
          { label: "Warranty", value: quote.warranty ?? "—" },
          { label: "GST", value: interState ? "IGST (inter-state)" : "CGST + SGST (intra-state)" },
          ...(quote.notes ? [{ label: "Notes", value: quote.notes }] : []),
        ]} />
      </Card>

      <Card title={`Quoted lines (${quote.lines.length} of ${rfq.lines.length})`}>
        <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
          <table className="w-full min-w-[820px] border-collapse text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="px-3 py-2">Line</th>
                <th className="px-3 py-2 text-right">Qty</th>
                <th className="px-3 py-2 text-right">Rate</th>
                <th className="px-3 py-2 text-right">Disc.</th>
                <th className="px-3 py-2 text-right">Net rate</th>
                <th className="px-3 py-2 text-right">Landed / unit</th>
                <th className="px-3 py-2 text-right">Value</th>
                <th className="px-3 py-2 text-right">GST</th>
                <th className="px-3 py-2">Lead / MOQ</th>
                <th className="px-3 py-2">Award</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {formLines.map((fl) => {
                const l = quote.lines.find((x) => x.rfqLineId === fl.rfqLineId);
                const p = priced.lines.find((x) => x.key === fl.rfqLineId);
                if (!l || !p) {
                  return (
                    <tr key={fl.rfqLineId}>
                      <td className="px-3 py-2"><span className="mr-1 text-xs text-slate-400">#{fl.lineNo}</span>{fl.label}</td>
                      <td colSpan={9} className="px-3 py-2 text-xs text-slate-400">Not quoted</td>
                    </tr>
                  );
                }
                return (
                  <tr key={fl.rfqLineId} className="align-top">
                    <td className="px-3 py-2">
                      <span className="mr-1 text-xs text-slate-400">#{fl.lineNo}</span>{fl.label}
                      {(l.make || l.remarks) && <div className="text-xs text-slate-500">{[l.make ? `make ${l.make}` : null, l.remarks].filter(Boolean).join(" · ")}</div>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{p.qty} {fl.uom ?? ""}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{inr(Number(l.rate))}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{Number(l.discountPct) ? `${Number(l.discountPct)}%` : "—"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{inr(p.netRate)}</td>
                    <td className="px-3 py-2 text-right font-medium tabular-nums text-indigo-700">{inr(p.landedUnit)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{inr(p.amount)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-500">{Number(l.gstRate)}% · {inr(p.gstAmount)}</td>
                    <td className="px-3 py-2 text-xs text-slate-600">{l.leadTimeDays ?? quote.deliveryDays ?? "—"} d{l.moq !== null ? ` · MOQ ${Number(l.moq)}` : ""}</td>
                    <td className="px-3 py-2 text-xs">
                      {l.awarded ? <span className="inline-flex items-center gap-1 font-semibold text-emerald-700"><Trophy className="h-3.5 w-3.5" />{Number(l.awardedQty ?? p.qty)}</span> : "—"}
                      {l.awardReason && <div className="italic text-slate-500">{l.awardReason}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="ml-auto mt-4 w-full max-w-sm space-y-1 text-sm">
          <div className="flex justify-between text-slate-600"><span>Material value</span><span className="tabular-nums">{inr(priced.subtotal)}</span></div>
          {Number(quote.freight) > 0 && <div className="flex justify-between text-slate-600"><span>Freight</span><span className="tabular-nums">{inr(Number(quote.freight))}</span></div>}
          {Number(quote.otherCharges) > 0 && <div className="flex justify-between text-slate-600"><span>Other charges</span><span className="tabular-nums">{inr(Number(quote.otherCharges))}</span></div>}
          <div className="flex justify-between font-semibold text-slate-800"><span>Landed total (excl. GST)</span><span className="tabular-nums">{inr(priced.landedTotal)}</span></div>
          <div className="flex justify-between text-slate-600"><span>{interState ? "IGST" : "CGST + SGST"} (input credit)</span><span className="tabular-nums">{inr(priced.taxAmount)}</span></div>
          <div className="flex justify-between border-t border-slate-200 pt-1.5 text-base font-bold text-slate-900"><span>Total incl. GST</span><span className="tabular-nums">{inr(priced.totalInclGst)}</span></div>
        </div>
      </Card>
    </div>
  );
}
