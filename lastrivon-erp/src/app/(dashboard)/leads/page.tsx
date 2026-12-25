import { redirect } from "next/navigation";
import { requirePageAccess } from "@/lib/scoping";

/** Leads moved into the CRM section; old links and bookmarks keep working (filters included). */
export default async function LeadsRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePageAccess("crm");
  const sp = await searchParams;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    const s = Array.isArray(v) ? v[0] : v;
    if (s) qs.set(k, s);
  }
  const q = qs.toString();
  redirect(q ? `/crm/leads?${q}` : "/crm/leads");
}
