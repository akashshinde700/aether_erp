import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function MachinesPage() {
  const user = await requirePageAccess("machines");
  const rows = await prisma.machine.findMany({ orderBy: { code: "asc" }, include: { department: true } });
  const data = rows.map((m) => ({
    id: m.id, code: m.code, name: m.name,
    department: m.department?.name ?? "-",
    status: m.status, notes: m.notes ?? "",
  }));
  return (
    <div>
      <PageHeader title="Machines" subtitle="Shop-floor resources — retire instead of delete, history stays intact"
        actions={can(user.role, "machines", "write") ? <LinkButton href="/machines/new" label="New Machine" /> : undefined} />
      <DataTable rows={data} searchKeys={["code", "name", "department"]} exportName="machines"
        columns={[
          { key: "code", label: "Code" },
          { key: "name", label: "Name", type: "strong" },
          { key: "department", label: "Department" },
          { key: "status", label: "Status", type: "status" },
          { key: "notes", label: "Notes" },
        ]} />
    </div>
  );
}
