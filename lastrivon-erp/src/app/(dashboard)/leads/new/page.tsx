import { EntityForm } from "@/components/EntityForm";

export default function NewLeadPage() {
  return (
    <EntityForm title="New Lead" endpoint="/api/leads" successHref="/leads" back="/leads"
      fields={[
        { key: "name", label: "Contact name", type: "text", required: true },
        { key: "company", label: "Company", type: "text" },
        { key: "email", label: "Email", type: "email" },
        { key: "phone", label: "Phone", type: "text" },
        { key: "source", label: "Source", type: "select", defaultValue: "WEBSITE",
          opts: [{ value: "WEBSITE", label: "Website" }, { value: "REFERRAL", label: "Referral" }, { value: "EXHIBITION", label: "Exhibition" }, { value: "COLD_CALL", label: "Cold call" }] },
        { key: "value", label: "Opportunity value (₹)", type: "number" },
        { key: "notes", label: "Notes", type: "textarea", col: 2 },
      ]} />
  );
}
