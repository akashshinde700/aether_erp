import { requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function DispatchPage() {
  const user = await requirePageAccess("dispatch");
  const rows = await prisma.dispatchChallan.findMany({ orderBy: { id: "desc" }, include: { party: true, lines: true } });
  const data = rows.map((d) => ({ id: d.id, number: d.number, date: d.date, party: d.party.name, vehicleNo: d.vehicleNo ?? "-", lines: d.lines.length, status: d.status }));
  return (
    <div>
      <PageHeader title="Dispatch Challans" subtitle="Physical dispatch reduces stock — invoices do not"
        actions={can(user.role, "dispatch", "write") ? <LinkButton href="/dispatch/new" label="New Dispatch" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "party", "vehicleNo"]} rowHrefPattern="/dispatch/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "party", label: "Customer" },
          { key: "vehicleNo", label: "Vehicle" },
          { key: "lines", label: "Lines" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
