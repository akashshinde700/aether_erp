import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { posInt } from "@/lib/api";
import { requirePageAccess } from "@/lib/scoping";
import { crmCanEdit } from "@/lib/crm";
import { CrmForm } from "@/components/crm/CrmForm";
import { crmUserOptions, customerOptions } from "../../../_lib/data";
import { contactSections } from "../../../_lib/forms";

export const dynamic = "force-dynamic";

export default async function EditContactPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("crm", "write");
  const id = posInt((await params).id);
  if (!id) notFound();
  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact) notFound();
  if (!crmCanEdit(user, contact)) {
    return (
      <div className="mx-auto max-w-lg rounded-xl bg-white p-6 text-center shadow-sm ring-1 ring-slate-200">
        <h1 className="text-base font-semibold text-slate-900">This contact cannot be edited</h1>
        <p className="mt-1 text-sm text-slate-500">Only the owner of this contact or a manager can change it.</p>
        <Link href={`/crm/contacts/${contact.id}`} className="mt-4 inline-block text-sm font-medium text-indigo-600 hover:underline">Back to the contact</Link>
      </div>
    );
  }
  const [users, customers] = await Promise.all([crmUserOptions(), customerOptions()]);
  return (
    <CrmForm
      title={`Edit contact: ${contact.name}`}
      endpoint={`/api/contacts/${contact.id}`}
      method="PUT"
      sections={contactSections({ users, customers })}
      initial={{
        name: contact.name, designation: contact.designation, department: contact.department, phone: contact.phone, altPhone: contact.altPhone,
        email: contact.email, partyId: contact.partyId, company: contact.company, city: contact.city, isPrimary: contact.isPrimary,
        ownerId: contact.ownerId, notes: contact.notes,
      }}
      successHref={`/crm/contacts/${contact.id}`}
      cancelHref={`/crm/contacts/${contact.id}`}
      submitLabel="Save changes"
    />
  );
}
