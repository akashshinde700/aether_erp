import { notFound } from "next/navigation";
import { PartyForm } from "@/components/party/PartyForm";
import { contactToRow, partyToFormValues } from "@/components/party/partyFormValues";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function EditPartyPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess("parties", "write");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const p = await prisma.party.findUnique({
    where: { id: recordId },
    include: { contacts: { orderBy: [{ isPrimary: "desc" }, { name: "asc" }] } },
  });
  if (!p) notFound();
  const salespeople = await prisma.user.findMany({
    where: { OR: [{ isActive: true, role: { in: ["ADMIN", "MANAGER", "STAFF"] } }, ...(p.salespersonId ? [{ id: p.salespersonId }] : [])] },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });
  const { contacts, ...row } = p;
  return (
    <PartyForm
      mode="edit"
      partyId={p.id}
      initial={partyToFormValues(row as unknown as Record<string, unknown>)}
      initialContacts={contacts.map(contactToRow)}
      salespeople={salespeople}
      backHref={`/parties/${p.id}`}
    />
  );
}
