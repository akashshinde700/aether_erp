import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { fmtMoney } from "@/lib/format";
import { crmCanEdit, dealFinalMessage } from "@/lib/crm";
import { dealFinalSalesOrder } from "@/server/api/crm";
import { CrmForm } from "@/components/crm/CrmForm";
import { contactOptions, crmUserOptions, customerOptions, dateInput, leadOptions } from "../../../_lib/data";
import { PROBABILITY_BY_STAGE, dealSections } from "../../../_lib/forms";

export const dynamic = "force-dynamic";

export default async function EditDealPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("crm", "write");
  const id = posInt((await params).id);
  if (!id) notFound();
  const deal = await prisma.deal.findUnique({ where: { id } });
  if (!deal) notFound();

  if (!crmCanEdit(user, deal)) {
    return (
      <div className="mx-auto max-w-lg rounded-xl bg-white p-6 text-center shadow-sm ring-1 ring-slate-200">
        <h1 className="text-base font-semibold text-slate-900">This deal cannot be edited</h1>
        <p className="mt-1 text-sm text-slate-500">Only the owner of this deal, the user who created it, or a manager can change it. You can still log activities and add tasks.</p>
        <Link href={`/crm/deals/${deal.id}`} className="mt-4 inline-block text-sm font-medium text-indigo-600 hover:underline">Back to the deal</Link>
      </div>
    );
  }

  const [users, customers, contacts, leads, quotes, finalSo] = await Promise.all([
    crmUserOptions(),
    customerOptions(),
    contactOptions(),
    leadOptions([deal.leadId]),
    can(user.role, "quotations", "read")
      ? prisma.quotation.findMany({ select: { id: true, number: true, partyId: true, total: true, party: { select: { name: true } } }, orderBy: { date: "desc" }, take: 1000 })
      : Promise.resolve(null),
    dealFinalSalesOrder(deal),
  ]);
  const quotations = quotes?.map((q) => ({ value: String(q.id), label: q.number, sub: `${q.party.name} · ${fmtMoney(Number(q.total))}`, group: String(q.partyId) }));
  // A won deal whose quotation became a sales order is final: stage, customer and quotation stay.
  const lockedStage = finalSo
    ? { stage: deal.stage, reason: dealFinalMessage(deal.number, finalSo.number), partyId: deal.partyId, quotationId: deal.quotationId }
    : undefined;
  const sections = dealSections({ users, customers, contacts, leads, quotations, lockedStage });
  // The quotation picker only offers the chosen customer's quotations.
  if (!lockedStage) for (const s of sections) for (const f of s.fields) if (f.key === "quotationId") f.filterBy = "partyId";

  return (
    <CrmForm
      title={`Edit deal ${deal.number}`}
      subtitle={deal.name}
      endpoint={`/api/deals/${deal.id}`}
      method="PUT"
      sections={sections}
      initial={{
        name: deal.name, dealType: deal.dealType, partyId: deal.partyId, contactId: deal.contactId, leadId: deal.leadId,
        value: Number(deal.value), stage: deal.stage, probability: deal.probability, expectedCloseDate: dateInput(deal.expectedCloseDate),
        ownerId: deal.ownerId, source: deal.source, quotationId: deal.quotationId, lostReason: deal.lostReason, competitor: deal.competitor, notes: deal.notes,
      }}
      derive={{ from: "stage", to: "probability", map: PROBABILITY_BY_STAGE }}
      successHref={`/crm/deals/${deal.id}`}
      cancelHref={`/crm/deals/${deal.id}`}
      submitLabel="Save changes"
    />
  );
}
