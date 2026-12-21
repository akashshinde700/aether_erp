import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { EntityForm } from "@/components/EntityForm";

export const dynamic = "force-dynamic";

export default async function NewCustomerMaterialPage() {
  const user = await requirePageAccess("customer-material", "write");
  const jcScope = await jobcardWhereForUser(user);
  const [parties, jobcards, transactions, items] = await Promise.all([
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] }, isActive: true }, orderBy: { name: "asc" } }),
    prisma.jobcard.findMany({ where: { AND: [jcScope, { status: { not: "CANCELLED" } }] }, orderBy: { id: "desc" }, take: 50, select: { id: true, number: true, itemDescription: true, transactionId: true, inwardMovementId: true } }),
    prisma.jobworkTransaction.findMany({
      where: { cancelledAt: null },
      orderBy: { id: "desc" },
      take: 100,
      include: { inwardParty: { select: { id: true, name: true } }, inwardMovements: { where: { kind: "IN" }, orderBy: { id: "asc" } } },
    }),
    prisma.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
  ]);
  const inwardOptions = transactions.flatMap((transaction) => transaction.inwardMovements.map((movement) => ({
    value: movement.id,
    label: `#${movement.id} · ${transaction.number} · ${transaction.inwardParty.name} · ${movement.itemDescription} · ${movement.lotBatchNo ?? "no lot"} · ${Number(movement.qty)} ${movement.uom}`,
  })));
  return (
    <EntityForm title="Record Customer Material Movement"
      subtitle="IN = material received from the Inward Party · OUT/RETURN = linked by exact Inward ID · linked rows never use party-name balance closure"
      endpoint="/api/customer-material" successHref="/customer-material" back="/customer-material"
      fields={[
        { key: "transactionId", label: "Jobwork transaction", type: "select", col: 1, hint: "Optional — links IN/OUT/RETURN to a single customer-material cycle.",
          opts: [{ value: "", label: "— Not linked (standalone entry) —" }, ...transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Inward ${transaction.inwardParty.name}` }))] },
        { key: "partyId", label: "Customer (material owner)", type: "select", required: true,
          opts: [{ value: "", label: "— Select customer —" }, ...parties.map((p) => ({ value: p.id, label: `${p.name}${p.gstin ? ` · ${p.gstin}` : ""}${p.city ? ` · ${p.city}` : ""}` }))] },
        { key: "kind", label: "Movement", type: "select", required: true,
          opts: [
            { value: "IN", label: "IN — received from customer" },
            { value: "OUT", label: "OUT — issued to jobcard" },
            { value: "RETURN", label: "RETURN — back to customer" },
          ] },
        { key: "inwardMovementId", label: "Against inward row", type: "select", col: 1, hint: "OUT/RETURN must reference the exact IN row they draw from.",
          opts: [{ value: "", label: "— None / root IN row —" }, ...inwardOptions] },
        { key: "date", label: "Date", type: "date", required: true },
        { key: "itemId", label: "Material ID (where available)", type: "select", opts: [{ value: "", label: "— No Item master / description only —" }, ...items.map((item) => ({ value: item.id, label: `${item.code} · ${item.name}` }))] },
        { key: "itemDescription", label: "Material description", type: "text", required: true, placeholder: "MS Sheet 12mm — batch A7" },
        { key: "lotBatchNo", label: "Lot / Batch ID", type: "text", placeholder: "LOT-A7" },
        { key: "qty", label: "Quantity", type: "number", required: true },
        { key: "uom", label: "UoM", type: "select", opts: [
          { value: "KG", label: "KG" }, { value: "NOS", label: "NOS" }, { value: "MTR", label: "MTR" }, { value: "SQM", label: "SQM" },
        ] },
        { key: "jobcardId", label: "Against jobcard (for OUT)", type: "select", col: 1,
          opts: [{ value: "", label: "— None —" }, ...jobcards.map((j) => ({ value: j.id, label: `${j.number} · ${j.itemDescription}${j.inwardMovementId ? ` · Inward #${j.inwardMovementId}` : ""}` }))] },
        { key: "refNo", label: "Challan / reference no.", type: "text", placeholder: "DC-1021" },
        { key: "remarks", label: "Remarks", type: "textarea" },
      ]} />
  );
}
