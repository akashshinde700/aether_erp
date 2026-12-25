import Link from "next/link";
import type { Prisma } from "@prisma/client";
import { Contact, Star } from "lucide-react";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { DataTable } from "@/components/DataTable";
import { LinkButton, PageHeader } from "@/components/ui";
import { FilterBar, type UrlFilter } from "@/components/crm/FilterBar";
import { crmUserOptions, posIntOrNull, spRecord } from "../_lib/data";

export const dynamic = "force-dynamic";

/** People at customers and prospects — searchable by name, company, phone or email. */
export default async function ContactsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requirePageAccess("crm");
  const sp = spRecord(await searchParams);
  const canWrite = can(user.role, "crm", "write");

  const and: Prisma.ContactWhereInput[] = [];
  const partyId = posIntOrNull(sp.party);
  if (partyId) and.push({ partyId });
  if (sp.owner === "me") and.push({ ownerId: user.id });
  else if (sp.owner === "none") and.push({ ownerId: null });
  else if (posIntOrNull(sp.owner)) and.push({ ownerId: posIntOrNull(sp.owner)! });
  if (sp.kind === "customer") and.push({ partyId: { not: null } });
  else if (sp.kind === "prospect") and.push({ partyId: null });
  if (sp.primary === "1") and.push({ isPrimary: true });

  const [contacts, users, party, total] = await Promise.all([
    prisma.contact.findMany({
      where: { AND: and },
      include: { party: { select: { id: true, name: true, code: true } }, owner: { select: { name: true } } },
      orderBy: [{ name: "asc" }],
      take: 3000,
    }),
    crmUserOptions(),
    partyId ? prisma.party.findUnique({ where: { id: partyId }, select: { name: true } }) : Promise.resolve(null),
    prisma.contact.count(),
  ]);

  const filters: UrlFilter[] = [
    { key: "kind", label: "Type", options: [{ value: "customer", label: "At a customer" }, { value: "prospect", label: "Prospects (no customer)" }] },
    { key: "primary", label: "Primary", options: [{ value: "1", label: "Primary contacts only" }] },
    { key: "owner", label: "Owner", options: [{ value: "me", label: "Me" }, ...users.map((u) => ({ value: u.value, label: u.label })), { value: "none", label: "Unassigned" }] },
  ];
  const chips = partyId ? [{ key: "party", label: `Customer: ${party?.name ?? `#${partyId}`}` }] : [];

  const rows = contacts.map((c) => ({
    id: c.id,
    name: c.name,
    primary: c.isPrimary ? <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-400" aria-label="Primary contact" /> : "",
    designation: [c.designation, c.department].filter(Boolean).join(" · ") || "-",
    company: c.party?.name ?? c.company ?? "-",
    code: c.party?.code ?? "",
    phone: c.phone || c.altPhone || "-",
    email: c.email ?? "-",
    city: c.city ?? "-",
    owner: c.owner?.name ?? "-",
  }));

  return (
    <div>
      <PageHeader title="Contacts" subtitle="Decision makers and buyers at your customers and prospects"
        actions={canWrite ? <LinkButton href={partyId ? `/crm/contacts/new?partyId=${partyId}` : "/crm/contacts/new"} label="+ New contact" /> : undefined} />
      {total === 0 ? (
        <div className="rounded-xl bg-white px-6 py-12 text-center shadow-sm ring-1 ring-slate-200">
          <Contact className="mx-auto h-10 w-10 text-indigo-300" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-800">No contacts yet</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">Converting a lead adds its contact automatically. You can also add the buyers, engineers and accounts people you deal with.</p>
          {canWrite && <div className="mt-4"><LinkButton href="/crm/contacts/new" label="+ Add a contact" /></div>}
        </div>
      ) : (
        <>
          <FilterBar basePath="/crm/contacts" filters={filters} values={sp} chips={chips} />
          <DataTable rows={rows} pageSize={25} rowHrefPattern="/crm/contacts/" exportName="contacts"
            searchKeys={["name", "designation", "company", "code", "phone", "email", "city", "owner"]}
            emptyText="No contacts match these filters."
            columns={[
              { key: "name", label: "Name", type: "strong" },
              { key: "primary", label: "" },
              { key: "designation", label: "Designation" },
              { key: "company", label: "Company" },
              { key: "phone", label: "Phone" },
              { key: "email", label: "Email" },
              { key: "city", label: "City" },
              { key: "owner", label: "Owner" },
            ]} />
          <p className="mt-3 text-[11px] text-slate-400">
            Customer contacts also show on the customer&apos;s deals. <Link href="/parties" className="text-indigo-600 hover:underline">Open customers</Link>
          </p>
        </>
      )}
    </div>
  );
}
