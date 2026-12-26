import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { CrmForm } from "@/components/crm/CrmForm";
import { loadPrefillParty, withPartyOption } from "@/components/party/prefill";
import { contactOptions, crmUserOptions, customerOptions, dealOptions, isoDaysFromToday, leadOptions, posIntOrNull, spRecord } from "../../_lib/data";
import { taskSections } from "../../_lib/forms";

export const dynamic = "force-dynamic";

/**
 * New CRM task; `?leadId= / ?dealId= / ?contactId= / ?partyId=` link it to that record.
 * `?partyId=` (Party 360 → CRM → Task) must name an active party of any type — a follow-up can be
 * with a supplier too — and the task then returns to that party's CRM tab. A linked party the
 * customer picker does not list (a supplier, or an inactive customer of the deal) is added to it, so
 * the form shows the link it will save.
 */
export default async function NewTaskPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm", "write");
  const sp = spRecord(await searchParams);
  const leadId = posIntOrNull(sp.leadId);
  const dealId = posIntOrNull(sp.dealId);
  const contactId = posIntOrNull(sp.contactId);
  const party = await loadPrefillParty(prisma, sp.partyId, "any");
  let partyId = party?.id ?? null;
  if (!partyId && dealId) partyId = (await prisma.deal.findUnique({ where: { id: dealId }, select: { partyId: true } }))?.partyId ?? null;
  if (!partyId && contactId) partyId = (await prisma.contact.findUnique({ where: { id: contactId }, select: { partyId: true } }))?.partyId ?? null;

  const [users, leads, deals, contacts, customers, linked] = await Promise.all([
    crmUserOptions(), leadOptions([leadId]), dealOptions([dealId]), contactOptions(), customerOptions(),
    party ?? (partyId ? prisma.party.findUnique({ where: { id: partyId }, select: { id: true, code: true, name: true, type: true, isActive: true, city: true } }) : null),
  ]);
  const back = dealId ? `/crm/deals/${dealId}` : leadId ? `/crm/leads/${leadId}` : contactId ? `/crm/contacts/${contactId}`
    : party && can(user.role, "parties", "read") ? `/parties/${party.id}?tab=crm` : "/crm/tasks";

  return (
    <CrmForm
      key={`${partyId ?? ""}:${dealId ?? ""}:${leadId ?? ""}:${contactId ?? ""}`}
      title="New task"
      subtitle="Plan the next step — it shows on the dashboard and the linked record"
      endpoint="/api/crm-tasks"
      method="POST"
      sections={taskSections({ users, leads, deals, contacts, customers: withPartyOption(customers, linked) })}
      initial={{
        subject: sp.subject, type: ["CALL", "MEETING", "TASK", "EMAIL"].includes(sp.type ?? "") ? sp.type : "TASK",
        priority: "MEDIUM", status: "NOT_STARTED", assignedToId: String(user.id),
        dueDate: isoDaysFromToday(1), leadId, dealId, contactId, partyId,
      }}
      successHref={back === "/crm/tasks" ? "/crm/tasks/{id}" : back}
      cancelHref={back}
      submitLabel="Save task"
    />
  );
}
