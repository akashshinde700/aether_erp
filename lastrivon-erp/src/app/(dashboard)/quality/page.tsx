import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function QualityPage() {
  await requirePageAccess("quality");
  const rows = await prisma.qualityCheck.findMany({ orderBy: { id: "desc" }, include: { lines: true } });
  const data = rows.map((q) => ({ id: q.id, number: q.number, date: q.date, refType: q.refType, refNo: q.refNo, inspector: q.inspector ?? "-", params: q.lines.length, result: q.result }));
  return (
    <div>
      <PageHeader title="Quality Checks" subtitle="Parameter-level inspections against GRNs, jobcards and production"
        actions={<LinkButton href="/quality/new" label="New QC" />} />
      <DataTable rows={data} searchKeys={["number", "refNo", "inspector"]} rowHrefPattern="/quality/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "refType", label: "Against" },
          { key: "refNo", label: "Ref no" },
          { key: "inspector", label: "Inspector" },
          { key: "params", label: "Parameters" },
          { key: "result", label: "Result", type: "status" },
        ]} />
    </div>
  );
}
