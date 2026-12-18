import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function GrnPage() {
  const user = await requirePageAccess("grn");
  const rows = await prisma.gRN.findMany({ orderBy: { id: "desc" }, include: { party: true, po: true, lines: true } });
  const data = rows.map((g) => ({ id: g.id, number: g.number, date: g.date, party: g.party.name, po: g.po?.number ?? "-", lines: g.lines.length, status: g.status }));
  return (
    <div>
      <PageHeader title="Goods Receipts (GRN)" subtitle="Only an accepted GRN brings stock IN — with a purchase journal"
        actions={can(user.role, "grn", "write") ? <LinkButton href="/grn/new" label="New GRN" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "party"]} rowHrefPattern="/grn/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "party", label: "Supplier" },
          { key: "po", label: "Against PO" },
          { key: "lines", label: "Lines" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
