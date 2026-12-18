import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { MiniForm } from "@/components/MiniForm";
import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** Departments master — org setup for the assignment chain. */
export default async function DepartmentsPage() {
  const user = await requirePageAccess("departments");
  const canWrite = can(user.role, "departments", "write");

  const [departments, users] = await Promise.all([
    prisma.department.findMany({
      orderBy: { id: "asc" },
      include: {
        headUser: { select: { id: true, name: true } },
        members: { select: { id: true, name: true, role: true } },
        assignments: { select: { id: true, status: true } },
      },
    }),
    canWrite
      ? prisma.user.findMany({ where: { isActive: true, role: { in: ["DEPARTMENT_HEAD", "MANAGER", "ADMIN"] } }, orderBy: { name: "asc" }, select: { id: true, name: true, role: true } })
      : Promise.resolve([]),
  ]);

  return (
    <div className="space-y-5">
      <PageHeader title="Departments" subtitle="Org structure behind the assignment chain — each drawing is delegated into a department"
        actions={canWrite ? (
          <MiniForm label="New department" endpoint="/api/departments" title="New Department"
            fields={[
              { key: "name", label: "Name", type: "text", required: true, hint: "e.g. Machining" },
              { key: "code", label: "Code", type: "text", required: true, hint: "e.g. MCH" },
              { key: "description", label: "Description", type: "text" },
              { key: "headUserId", label: "Department head", type: "select",
                opts: [{ value: "", label: "— none —" }, ...users.map((u) => ({ value: u.id, label: `${u.name} · ${u.role.replace("_", " ").toLowerCase()}` }))] },
            ]} />
        ) : undefined} />

      <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <table className="min-w-full divide-y divide-slate-100 text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Code</th>
              <th className="px-4 py-2.5">Department</th>
              <th className="px-4 py-2.5">Head</th>
              <th className="px-4 py-2.5">Members</th>
              <th className="px-4 py-2.5">Delegated / open</th>
              <th className="px-4 py-2.5">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {departments.map((d) => {
              const open = d.assignments.filter((a) => !["COMPLETED", "CANCELLED"].includes(a.status)).length;
              return (
                <tr key={d.id} className="hover:bg-slate-50/60">
                  <td className="px-4 py-2.5 font-mono text-xs text-slate-500">{d.code}</td>
                  <td className="px-4 py-2.5 font-medium text-slate-800">{d.name}</td>
                  <td className="px-4 py-2.5 text-slate-600">{d.headUser?.name ?? "—"}</td>
                  <td className="px-4 py-2.5 text-slate-600">
                    {d.members.length}
                    <span className="ml-2 text-xs text-slate-400">
                      {d.members.slice(0, 4).map((m) => m.name.split(" ")[0]).join(", ")}
                      {d.members.length > 4 ? "…" : ""}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 tabular-nums text-slate-600">{d.assignments.length} / {open}</td>
                  <td className="px-4 py-2.5"><Badge status={d.isActive ? "ACTIVE" : "INACTIVE"} /></td>
                </tr>
              );
            })}
            {departments.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-sm text-slate-400">No departments yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
