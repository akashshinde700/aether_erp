import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { todayISO } from "@/lib/format";
import { PageHeader, LinkButton } from "@/components/ui";
import { REVISABLE_QUOTATION_STATUSES, quotationRevisionNumber, quotationRootNumber } from "@/server/api/salesFlow";
import { QuotationEditor } from "../QuotationEditor";
import { loadQuotationEditor, shiftedValidity } from "../data";

export const dynamic = "force-dynamic";

/**
 * Round 3 · C4: revise a sent / approved / rejected quotation (POST /api/quotations/:id/revise).
 * The form starts from the current offer, dated today with the same validity period.
 */
export default async function ReviseQuotationPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("quotations", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const data = await loadQuotationEditor(recordId);
  if (!data) notFound();
  const { q } = data;

  if (!(REVISABLE_QUOTATION_STATUSES as readonly string[]).includes(q.status)) {
    const why = q.status === "DRAFT"
      ? "it is still a draft — edit it instead"
      : q.status === "SUPERSEDED"
        ? `it was already revised${q.supersededBy ? ` as ${q.supersededBy.number}` : ""} — revise the latest revision`
        : q.status === "CONVERTED"
          ? `it is already converted${q.salesOrder ? ` into ${q.salesOrder.number}` : ""}`
          : `it is ${q.status.toLowerCase()}`;
    return (
      <div className="mx-auto max-w-2xl">
        <PageHeader title={`Revise ${q.number}`} subtitle={`Customer: ${q.party.name}`} />
        <div className="rounded-xl bg-white p-6 text-sm shadow-sm ring-1 ring-slate-200" data-testid="quotation-not-revisable">
          <p className="text-slate-700">{q.number} can&apos;t be revised: {why}.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            {q.status === "DRAFT" && <LinkButton href={`/quotations/${q.id}/edit`} label="Edit draft" />}
            {q.status === "SUPERSEDED" && q.supersededBy && <LinkButton href={`/quotations/${q.supersededBy.id}`} label={`Open ${q.supersededBy.number}`} />}
            <LinkButton href={`/quotations/${q.id}`} label="Back to the quotation" variant="secondary" />
          </div>
        </div>
      </div>
    );
  }

  const today = todayISO();
  const nextNumber = quotationRevisionNumber(quotationRootNumber(q), q.revisionNo + 1);
  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title={`Revise ${q.number}`}
        subtitle={`Creates ${nextNumber}; ${q.number} is kept as superseded and linked CRM deals follow the new revision`} />
      <QuotationEditor
        mode="revise"
        quotation={{ id: q.id, number: q.number }}
        nextNumber={nextNumber}
        initial={{ ...data.initial, date: today, validTill: shiftedValidity(q, today) }}
        parties={data.parties}
        items={data.items}
        salespeople={data.salespeople}
        requireApproval={data.requireApproval}
        companyState={data.companyState}
      />
    </div>
  );
}
