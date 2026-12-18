import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function EmployeesPage() {
  const user = await requirePageAccess("employees");
  const rows = await prisma.employee.findMany({
    orderBy: { name: "asc" },
    select: { id: true, code: true, name: true, department: true, designation: true, joinDate: true, phone: true, isActive: true },
  });
  const data = rows.map((e) => ({ id: e.id, code: e.code, name: e.name, department: e.department ?? "-", designation: e.designation ?? "-", joinDate: e.joinDate, phone: e.phone ?? "-", isActive: e.isActive, active: e.isActive ? "Active" : "Inactive" }));
  return (
    <div>
      <PageHeader title="Employees" subtitle="Workforce master"
        actions={can(user.role, "employees", "write") ? <LinkButton href="/employees/new" label="New Employee" /> : undefined} />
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
