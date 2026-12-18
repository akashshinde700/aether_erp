import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { EntityForm } from "@/components/EntityForm";

export const dynamic = "force-dynamic";

export default async function NewCustomerMaterialPage() {
  const user = await requirePageAccess("customer-material", "write");
  const jcScope = await jobcardWhereForUser(user);
  const [parties, jobcards] = await Promise.all([
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] }, isActive: true }, orderBy: { name: "asc" } }),
    prisma.jobcard.findMany({ where: { AND: [jcScope, { status: { not: "CANCELLED" } }] }, orderBy: { id: "desc" }, take: 50, select: { id: true, number: true, itemDescription: true } }),
  ]);
  return (
    <EntityForm title="Record Customer Material Movement"
      subtitle="IN = material received from the customer · OUT = issued to a jobcard · RETURN = sent back to the customer"
      endpoint="/api/customer-material" successHref="/customer-material" back="/customer-material"
      fields={[
        { key: "partyId", label: "Customer", type: "select", required: true,
          opts: [{ value: "", label: "— Select customer —" }, ...parties.map((p) => ({ value: p.id, label: p.name }))] },
        { key: "kind", label: "Movement", type: "select", required: true,
          opts: [
            { value: "IN", label: "IN — received from customer" },
            { value: "OUT", label: "OUT — issued to jobcard" },
            { value: "RETURN", label: "RETURN — back to customer" },
          ] },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "itemDescription", label: "Material description", type: "text", required: true, placeholder: "MS Sheet 12mm — batch A7" },
        { key: "qty", label: "Quantity", type: "number", required: true },
        { key: "uom", label: "UoM", type: "select", opts: [
          { value: "KG", label: "KG" }, { value: "NOS", label: "NOS" }, { value: "MTR", label: "MTR" }, { value: "SQM", label: "SQM" },
        ] },
        { key: "jobcardId", label: "Against jobcard (for OUT)", type: "select", col: 1,
          opts: [{ value: "", label: "— None —" }, ...jobcards.map((j) => ({ value: j.id, label: `${j.number} · ${j.itemDescription}` }))] },
        { key: "refNo", label: "Challan / reference no.", type: "text", placeholder: "DC-1021" },
        { key: "remarks", label: "Remarks", type: "textarea" },
      ]} />
  );
}
