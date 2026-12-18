import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { VendorBillForm } from "./VendorBillForm";

export const dynamic = "force-dynamic";

export default async function NewVendorBillPage() {
  await requirePageAccess("vendor-bills", "write");
  const [suppliers, grns] = await Promise.all([
    prisma.party.findMany({ where: { type: { in: ["SUPPLIER", "BOTH"] }, isActive: true }, orderBy: { name: "asc" } }),
    prisma.gRN.findMany({ where: { status: "ACCEPTED" }, orderBy: { id: "desc" }, take: 30, include: { party: true } }),
  ]);
  return (
    <VendorBillForm
      suppliers={suppliers.map((s) => ({ id: s.id, name: s.name }))}
      grns={grns.map((g) => ({ id: g.id, number: g.number, partyName: g.party.name }))}
    />
  );
}
