import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function ProcessesPage() {
  const user = await requirePageAccess("processes");
  const rows = await prisma.process.findMany({ orderBy: { code: "asc" } });
  const data = rows.map((p) => ({
    id: p.id, code: p.code, name: p.name, description: p.description ?? "-",
  }));
  return (
    <div>
      <PageHeader title="Processes" subtitle="Routing steps used on jobcard operations (UTech processes master)"
        actions={can(user.role, "processes", "write") ? <LinkButton href="/processes/new" label="New Process" /> : undefined} />
      <DataTable rows={data} searchKeys={["code", "name", "description"]} exportName="processes"
        columns={[
          { key: "code", label: "Code" },
          { key: "name", label: "Process", type: "strong" },
          { key: "description", label: "Description" },
        ]} />
    </div>
  );
}
