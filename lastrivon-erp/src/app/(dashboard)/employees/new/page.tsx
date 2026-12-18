import { EntityForm } from "@/components/EntityForm";
import { requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function NewEmployeePage() {
  await requirePageAccess("employees", "write");
  return (
    <EntityForm title="New Employee" endpoint="/api/employees" successHref="/employees" back="/employees"
      fields={[
        { key: "code", label: "Code", type: "text", placeholder: "EMP-011" },
        { key: "name", label: "Name", type: "text", required: true },
        { key: "department", label: "Department", type: "text", placeholder: "Production" },
        { key: "designation", label: "Designation", type: "text", placeholder: "Machine Operator" },
        { key: "email", label: "Email", type: "email" },
        { key: "phone", label: "Phone", type: "text" },
        { key: "joinDate", label: "Join date", type: "date", required: true },
        { key: "salary", label: "Salary (₹/month)", type: "number" },
      ]} />
  );
}
