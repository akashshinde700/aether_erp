import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { issueSlipWhereForUser, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export default async function IssueSlipsPage() {
  const user = await requirePageAccess("issue-slips");
  const where = await issueSlipWhereForUser(user);
  const rows = await prisma.issueSlip.findMany({
    where,
    orderBy: { id: "desc" },
    include: { warehouse: true, jobcard: true, bom: true, lines: { include: { item: true } } },
  });
  const data = rows.map((s) => ({
    id: s.id, number: s.number, date: s.date, warehouse: s.warehouse.name,
    bay: s.bay, equipment: s.equipment ?? "-",
    jobcard: s.jobcard?.number ?? "-",
    project: s.jobcard?.projectNumber ?? "-",
    bom: s.bom?.code ?? "-",
    lines: s.lines.length,
    qty: s.lines.reduce((sum, l) => sum + Number(l.qty), 0),
    status: s.status,
  }));
  return (
    <div>
      <PageHeader title="Issue Slips" subtitle="Material issued from the store to a shop-floor bay — against a project and its BOM; stock moves Main Store → Bay"
        actions={can(user.role, "issue-slips", "write") ? <LinkButton href="/issue-slips/new" label="New Issue Slip" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "bay", "equipment", "jobcard", "project", "bom"]} rowHrefPattern="/issue-slips/"
        exportName="issue-slips"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },
          { key: "bay", label: "Bay" },
          { key: "equipment", label: "Equipment" },
          { key: "jobcard", label: "Jobcard" },
          { key: "project", label: "Project" },
          { key: "bom", label: "BOM" },
          { key: "lines", label: "Lines", type: "num" },
          { key: "qty", label: "Total qty", type: "qty" },
          { key: "status", label: "Status", type: "status" },
        ]} />
      {data.length === 0 && (
        <div className="mt-4 rounded-lg bg-white p-8 text-center text-sm text-slate-400 ring-1 ring-slate-200">
          No issue slips yet — issue material to a bay against a project BOM.
        </div>
      )}
    </div>
  );
}
