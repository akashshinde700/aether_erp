import { redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";

/** Lead capture moved into the CRM section. */
export default async function NewLeadRedirect() {
  await requirePageAccess("crm", "write");
  redirect("/crm/leads/new");
}
