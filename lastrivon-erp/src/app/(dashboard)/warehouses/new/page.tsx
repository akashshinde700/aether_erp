import { EntityForm } from "@/components/EntityForm";

export default function NewWarehousePage() {
  return (
    <EntityForm title="New Warehouse" endpoint="/api/warehouses" successHref="/warehouses" back="/warehouses"
      fields={[
        { key: "code", label: "Code", type: "text", placeholder: "WH-QC", required: true },
        { key: "name", label: "Name", type: "text", required: true },
      ]} />
  );
}
