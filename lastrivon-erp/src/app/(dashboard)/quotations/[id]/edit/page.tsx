import { notFound } from "next/navigation";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { PageHeader, LinkButton } from "@/components/ui";
import { REVISABLE_QUOTATION_STATUSES } from "@/server/api/salesFlow";
import { QuotationEditor } from "../QuotationEditor";
import { loadQuotationEditor } from "../data";

export const dynamic = "force-dynamic";

/** Round 3 · C4: edit a DRAFT quotation in place (PUT /api/quotations/:id). */
export default async function EditQuotationPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("quotations", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const data = await loadQuotationEditor(recordId);
  if (!data) notFound();
  const { q } = data;

  if (q.status !== "DRAFT") {
    const revisable = (REVISABLE_QUOTATION_STATUSES as readonly string[]).includes(q.status);
    return (
      <div className="mx-auto max-w-2xl">
        <PageHeader title={`Edit ${q.number}`} subtitle={`Customer: ${q.party.name}`} />
        <div className="rounded-xl bg-white p-6 text-sm shadow-sm ring-1 ring-slate-200" data-testid="quotation-not-editable">
          <p className="text-slate-700">
            {q.number} is {q.status.toLowerCase()} — only a draft can be edited.
            {revisable ? " Revise it to change the offer: the revision gets the next number and this one is kept as superseded." : ""}
            {q.status === "SUPERSEDED" && q.supersededBy ? ` Its latest revision is ${q.supersededBy.number}.` : ""}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            {revisable && <LinkButton href={`/quotations/${q.id}/revise`} label="Revise" />}
            {q.status === "SUPERSEDED" && q.supersededBy && <LinkButton href={`/quotations/${q.supersededBy.id}`} label={`Open ${q.supersededBy.number}`} />}
            <LinkButton href={`/quotations/${q.id}`} label="Back to the quotation" variant="secondary" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title={`Edit draft ${q.number}`} subtitle="Change the offer before it is sent; saving replaces every line" />
      <QuotationEditor
        mode="edit"
        quotation={{ id: q.id, number: q.number }}
        initial={data.initial}
        parties={data.parties}
        items={data.items}
        salespeople={data.salespeople}
        requireApproval={data.requireApproval}
        companyState={data.companyState}
      />
    </div>
  );
}
