import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { CrmForm } from "@/components/crm/CrmForm";
import { contactOptions, crmUserOptions, customerOptions, leadOptions, posIntOrNull, resolveDealPrefillParty, spRecord } from "../../_lib/data";
import { PROBABILITY_BY_STAGE, dealSections } from "../../_lib/forms";

export const dynamic = "force-dynamic";

/**
 * New deal; `?leadId=` or `?partyId=` prefill the customer, contact, value and owner. The customer is
 * only preselected when it exists, is active and is a customer (CUSTOMER / BOTH); otherwise a notice says why.
 */
export default async function NewDealPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm", "write");
  const sp = spRecord(await searchParams);
  const leadId = posIntOrNull(sp.leadId);
  const partyParam = posIntOrNull(sp.partyId);

  const lead = leadId
    ? await prisma.lead.findUnique({ where: { id: leadId }, select: { id: true, name: true, company: true, requirement: true, value: true, partyId: true, source: true, ownerId: true, status: true } })
    : null;
  const { partyId, notice } = await resolveDealPrefillParty(partyParam, lead?.partyId ?? null);
  const [users, customers, contacts, leads, primary] = await Promise.all([
    crmUserOptions(),
    customerOptions(),
    contactOptions(),
    leadOptions([lead?.id]),
    partyId ? prisma.contact.findFirst({ where: { partyId }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }], select: { id: true } }) : Promise.resolve(null),
  ]);

  const initial: Record<string, string | number | null | undefined> = {
    stage: lead?.status === "QUALIFIED" ? "QUALIFIED" : "NEW_LEAD",
    probability: PROBABILITY_BY_STAGE[lead?.status === "QUALIFIED" ? "QUALIFIED" : "NEW_LEAD"],
    ownerId: String(lead?.ownerId ?? user.id),
    partyId, contactId: primary?.id ?? null,
    dealType: partyId ? "EXISTING_BUSINESS" : "NEW_BUSINESS",
  };
  if (lead) {
    initial.leadId = lead.id;
    initial.name = `${lead.company || lead.name} — ${lead.requirement?.slice(0, 60) || "opportunity"}`;
    initial.value = lead.value === null ? "" : Number(lead.value);
    initial.source = lead.source;
  } else if (partyId) {
    const name = customers.find((c) => c.value === String(partyId))?.label;
    if (name) initial.name = `${name} — `;
  }

  return (
    <>
      {notice && (
        <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 ring-1 ring-inset ring-amber-200" role="status" data-testid="deal-prefill-notice">
          {notice} Pick the customer below, or link the deal to a lead only.
        </p>
      )}
      <CrmForm
        title="New deal"
        subtitle={lead ? `From lead: ${lead.name}${lead.company ? ` (${lead.company})` : ""}` : "Add an opportunity to the pipeline"}
        endpoint="/api/deals"
        method="POST"
        sections={dealSections({ users, customers, contacts, leads })}
        initial={initial}
        derive={{ from: "stage", to: "probability", map: PROBABILITY_BY_STAGE }}
        successHref="/crm/deals/{id}"
        cancelHref={lead ? `/crm/leads/${lead.id}` : "/crm/deals"}
        submitLabel="Save deal"
      />
    </>
  );
}
