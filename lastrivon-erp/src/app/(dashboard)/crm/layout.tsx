import type { ReactNode } from "react";
import { requirePageAccess } from "@/lib/scoping";
import { CrmNav } from "@/components/crm/CrmNav";

/** CRM section shell: access check + Dashboard / Leads / Deals / Contacts / Tasks tabs. */
export default async function CrmLayout({ children }: { children: ReactNode }) {
  await requirePageAccess("crm");
  return (
    <div>
      <CrmNav />
      {children}
    </div>
  );
}
