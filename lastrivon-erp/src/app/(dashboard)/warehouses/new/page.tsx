import { EntityForm } from "@/components/EntityForm";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function NewWarehousePage() {
  await requirePageAccess("warehouses", "write");
  return (
    <EntityForm title="New Warehouse" endpoint="/api/warehouses" successHref="/warehouses" back="/warehouses"
      fields={[
        { key: "code", label: "Code", type: "text", placeholder: "WH-QC", required: true },
        { key: "name", label: "Name", type: "text", required: true },
      ]} />
  );
}
