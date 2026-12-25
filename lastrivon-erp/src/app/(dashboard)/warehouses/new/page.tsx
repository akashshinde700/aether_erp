import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { requirePageAccess } from "@/lib/scoping";
import { WarehouseForm } from "@/components/controls/WarehouseForm";

export const dynamic = "force-dynamic";

export default async function NewWarehousePage() {
  await requirePageAccess("warehouses", "write");
  const inCharges = await prisma.user.findMany({
    where: { isActive: true, role: { not: "VENDOR" } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, role: true },
  });
  return (
    <div className="max-w-3xl">
      <PageHeader title="New Warehouse" subtitle="A stock location: store, shop floor, QC hold, rejection or dispatch area" />
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <WarehouseForm mode="create" inCharges={inCharges}
          initial={{ code: "", name: "", kind: "STORE", address: "", gstin: "", inChargeId: "" }} />
      </div>
    </div>
  );
}
