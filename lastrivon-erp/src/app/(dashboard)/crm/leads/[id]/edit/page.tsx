import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { crmCanEdit, leadStatusOptions } from "@/lib/crm";
import { CrmForm } from "@/components/crm/CrmForm";
import { crmUserOptions, customerOptions, dateInput } from "../../../_lib/data";
import { leadSections } from "../../../_lib/forms";

export const dynamic = "force-dynamic";

export default async function EditLeadPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("crm", "write");
  const id = posInt((await params).id);
  if (!id) notFound();
  const lead = await prisma.lead.findUnique({ where: { id } });
  if (!lead) notFound();

  if (!crmCanEdit(user, lead) || lead.status === "CONVERTED") {
    return (
      <div className="mx-auto max-w-lg rounded-xl bg-white p-6 text-center shadow-sm ring-1 ring-slate-200">
        <h1 className="text-base font-semibold text-slate-900">This lead cannot be edited</h1>
        <p className="mt-1 text-sm text-slate-500">
          {lead.status === "CONVERTED"
            ? "It has been converted — update the customer or the deal instead."
            : "Only the owner of this lead, the user who created it, or a manager can change it. You can still log activities and add tasks."}
        </p>
        <Link href={`/crm/leads/${lead.id}`} className="mt-4 inline-block text-sm font-medium text-indigo-600 hover:underline">Back to the lead</Link>
      </div>
    );
  }

  const [users, customers] = await Promise.all([crmUserOptions(), customerOptions()]);
  return (
    <CrmForm
      title={`Edit lead: ${lead.name}`}
      subtitle={lead.number ? `Lead ${lead.number}` : `Lead #${lead.id}`}
      endpoint={`/api/leads/${lead.id}`}
      method="PUT"
      sections={leadSections({ users, customers, editing: { status: lead.status, options: leadStatusOptions(lead.status, user, lead) } })}
      initial={{
        name: lead.name, designation: lead.designation, company: lead.company, phone: lead.phone, altPhone: lead.altPhone, email: lead.email,
        website: lead.website, industry: lead.industry, source: lead.source, rating: lead.rating, value: lead.value === null ? "" : Number(lead.value),
        annualRevenue: lead.annualRevenue === null ? "" : Number(lead.annualRevenue),
        requirement: lead.requirement, partyId: lead.partyId, status: lead.status, ownerId: lead.ownerId, nextFollowUpAt: dateInput(lead.nextFollowUpAt),
        lostReason: lead.lostReason, address: lead.address, city: lead.city, stateCode: lead.stateCode, notes: lead.notes,
      }}
      successHref={`/crm/leads/${lead.id}`}
      cancelHref={`/crm/leads/${lead.id}`}
      submitLabel="Save changes"
      duplicateCheck={{ excludeId: lead.id }}
    />
  );
}
