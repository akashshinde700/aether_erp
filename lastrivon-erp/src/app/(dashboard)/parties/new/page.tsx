import { PartyForm } from "@/components/party/PartyForm";
import { emptyPartyValues } from "@/components/party/partyFormValues";
import { prisma } from "@/lib/db";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function NewPartyPage({ searchParams }: { searchParams: Promise<{ type?: string }> }) {
  await requirePageAccess("parties", "write");
  const { type } = await searchParams;
  const t = String(type ?? "").toUpperCase();
  const salespeople = await prisma.user.findMany({
    where: { isActive: true, role: { in: ["ADMIN", "MANAGER", "STAFF"] } },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });
  return (
    <PartyForm
      mode="create"
      initial={emptyPartyValues(t === "SUPPLIER" || t === "BOTH" ? t : "CUSTOMER")}
      initialContacts={[]}
      salespeople={salespeople}
      backHref={t === "SUPPLIER" ? "/parties?type=SUPPLIER" : t === "CUSTOMER" ? "/parties?type=CUSTOMER" : "/parties"}
    />
  );
}
