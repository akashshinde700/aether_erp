import { requirePageAccess } from "@/lib/scoping";
import { CrmForm } from "@/components/crm/CrmForm";
import { crmUserOptions, customerOptions, posIntOrNull, spRecord } from "../../_lib/data";
import { contactSections } from "../../_lib/forms";

export const dynamic = "force-dynamic";

/** New contact; `?partyId=` preselects the customer. */
export default async function NewContactPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm", "write");
  const sp = spRecord(await searchParams);
  const partyId = posIntOrNull(sp.partyId);
  const [users, customers] = await Promise.all([crmUserOptions(), customerOptions()]);
  return (
    <CrmForm
      title="New contact"
      subtitle="A person at a customer or prospect"
      endpoint="/api/contacts"
      method="POST"
      sections={contactSections({ users, customers })}
      initial={{ partyId, ownerId: String(user.id) }}
      successHref="/crm/contacts/{id}"
      cancelHref={partyId ? `/crm/contacts?party=${partyId}` : "/crm/contacts"}
      submitLabel="Save contact"
    />
  );
}
