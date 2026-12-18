import { prisma } from "@/lib/db";
import { EntityForm } from "@/components/EntityForm";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function NewJobworkTransactionPage() {
  await requirePageAccess("jobwork-transactions", "write");
  const parties = await prisma.party.findMany({
    where: { isActive: true, type: { in: ["CUSTOMER", "BOTH"] } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, code: true, gstin: true, city: true },
  });
  const options = parties.map((party) => ({
    value: party.id,
    label: `${party.name} · ${party.code}${party.gstin ? ` · ${party.gstin}` : ""}${party.city ? ` · ${party.city}` : ""}`,
  }));
  return (
    <EntityForm
      title="New Inward / Outward Transaction"
      subtitle="Select the three party roles independently. The original Inward and Bill To parties are retained for audit; same GSTIN at a different address remains a valid separate party."
      endpoint="/api/jobwork-transactions"
      successHref="/jobwork-transactions"
      back="/jobwork-transactions"
      fields={[
        { key: "date", label: "Transaction Date", type: "date", required: true },
        { key: "inwardPartyId", label: "Inward Party (material owner)", type: "select", required: true, opts: [{ value: "", label: "— Select Inward Party —" }, ...options] },
        { key: "outwardPartyId", label: "Outward Party (dispatch customer)", type: "select", required: true, opts: [{ value: "", label: "— Select Outward Party —" }, ...options] },
        { key: "billToPartyId", label: "Bill To Party (invoice customer)", type: "select", required: true, opts: [{ value: "", label: "— Select Bill To Party —" }, ...options] },
        { key: "notes", label: "Notes", type: "textarea", col: 2 },
      ]}
    />
  );
}
