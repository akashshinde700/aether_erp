import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function LeadsPage() {
  await requirePageAccess("leads");
  const rows = await prisma.lead.findMany({ orderBy: { createdAt: "desc" } });
  const data = rows.map((l) => ({ id: l.id, name: l.name, company: l.company ?? "-", source: l.source ?? "-", value: Number(l.value ?? 0), status: l.status, createdAt: l.createdAt }));
  return (
    <div>
      <PageHeader title="Leads" subtitle="CRM pipeline — NEW → CONTACTED → QUALIFIED → PROPOSAL → WON/LOST"
        actions={<LinkButton href="/leads/new" label="New Lead" />} />
      <DataTable rows={data} searchKeys={["name", "company", "source"]}
        columns={[
          { key: "name", label: "Lead", type: "strong" },
          { key: "company", label: "Company" },
          { key: "source", label: "Source" },
          { key: "value", label: "Value", type: "money" },          { key: "createdAt", label: "Created", type: "date" },          { key: "status", label: "Status", type: "status" },
        ]} />
      <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-6">
        {["NEW", "CONTACTED", "QUALIFIED", "PROPOSAL", "WON", "LOST"].map((st) => (
          <div key={st} className="rounded-lg bg-white p-3 text-center shadow-sm ring-1 ring-slate-200">
            <div className="text-lg font-bold text-slate-900">{data.filter((r) => r.status === st).length}</div>
            <div className="text-[11px] text-slate-500">{st}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
