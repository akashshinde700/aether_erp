import { requirePageAccess } from "@/lib/scoping";
import { CrmForm } from "@/components/crm/CrmForm";
import { crmUserOptions, customerOptions, spRecord } from "../../_lib/data";
import { leadSections } from "../../_lib/forms";

export const dynamic = "force-dynamic";

/** New lead. `?name=&company=&phone=&email=&source=` prefill (e.g. from a phone enquiry). */
export default async function NewLeadPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm", "write");
  const sp = spRecord(await searchParams);
  const [users, customers] = await Promise.all([crmUserOptions(), customerOptions()]);
  return (
    <CrmForm
      title="New lead"
      subtitle="Capture the enquiry — the app warns you if this phone or email is already in the CRM."
      endpoint="/api/leads"
      method="POST"
      sections={leadSections({ users, customers })}
      initial={{
        status: "NOT_CONTACTED",
        ownerId: String(user.id),
        name: sp.name, company: sp.company, phone: sp.phone, email: sp.email, source: sp.source,
        partyId: sp.partyId,
      }}
      successHref="/crm/leads/{id}"
      cancelHref="/crm/leads"
      submitLabel="Save lead"
      duplicateCheck={{}}
    />
  );
}
