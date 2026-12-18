import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function EmployeesPage() {
  await requirePageAccess("employees");
  const rows = await prisma.employee.findMany({ orderBy: { name: "asc" } });
  const data = rows.map((e) => ({ id: e.id, code: e.code, name: e.name, department: e.department ?? "-", designation: e.designation ?? "-", joinDate: e.joinDate, phone: e.phone ?? "-", isActive: e.isActive, active: e.isActive ? "Active" : "Inactive" }));
  return (
    <div>
      <PageHeader title="Employees" subtitle="Workforce master"
        actions={<LinkButton href="/employees/new" label="New Employee" />} />
      <DataTable rows={data} searchKeys={["name", "code", "designation", "department"]}
        columns={[
          { key: "code", label: "Code" },
          { key: "name", label: "Name", type: "strong" },
          { key: "department", label: "Department" },
          { key: "designation", label: "Designation" },
          { key: "joinDate", label: "Joined", type: "date" },          { key: "phone", label: "Phone" },
          { key: "active", label: "Status", type: "badge" },
        ]} />
    </div>
  );
}
