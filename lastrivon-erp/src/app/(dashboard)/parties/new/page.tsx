import { EntityForm } from "@/components/EntityForm";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function NewPartyPage() {
  await requirePageAccess("parties", "write");
  return (
    <EntityForm
      title="New Party" subtitle="Customer, supplier or both"
      endpoint="/api/parties" successHref="/parties" back="/parties"
      fields={[
        { key: "name", label: "Name", type: "text", required: true, col: 2 },
        { key: "type", label: "Type", type: "select", defaultValue: "CUSTOMER",
          opts: [{ value: "CUSTOMER", label: "Customer" }, { value: "SUPPLIER", label: "Supplier" }, { value: "BOTH", label: "Customer & Supplier" }] },
        { key: "gstin", label: "GSTIN", type: "text", placeholder: "27ABCDE1234F1Z5" },
        { key: "stateCode", label: "GST state code", type: "number", placeholder: "27 = Maharashtra", defaultValue: 27 },
        { key: "email", label: "Email", type: "email" },
        { key: "phone", label: "Phone", type: "text" },
        { key: "addressLine", label: "Address", type: "text", col: 2 },
        { key: "city", label: "City", type: "text" },
        { key: "pincode", label: "Pincode", type: "text" },
        { key: "msebNo", label: "MSEB consumer no.", type: "text", placeholder: "041234567890", col: 1 },
        { key: "creditLimit", label: "Credit limit (₹)", type: "number", defaultValue: 0 },
        { key: "creditDays", label: "Credit days", type: "number", defaultValue: 30 },
      ]}
    />
  );
}
