import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton, Badge } from "@/components/ui";
import { fmtDate, fmtQty } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function JobcardsPage() {
  // UTech row-scoping semantics: an OPERATOR only ever sees jobcards assigned
  // to them (either directly or through a drawing assignment on that card);
  // every other role sees the full list.
  const user = await getSessionUser();
  let where: any = {};
  if (user?.role === "OPERATOR") {
    const asg = await prisma.assignment.findMany({
      where: { assignedToId: user.id, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a: any) => a.attachment.refId))];
    where = { OR: [{ assignedOperatorId: user.id }, ...(ids.length ? [{ id: { in: ids } }] : [])] };
  }
  const rows = await prisma.jobcard.findMany({ where, orderBy: { id: "desc" }, include: { party: true, operations: true } });
  const data = rows.map((j) => ({
    id: j.id, number: j.number, date: j.date, party: j.party?.name ?? "-",
    itemDescription: j.itemDescription, qtyOrdered: Number(j.qtyOrdered),
    qtyProduced: Number(j.qtyProduced), status: j.status, priority: j.priority,
    opsDone: j.operations.filter((o) => o.status === "COMPLETED").length, opsTotal: j.operations.length,
    progress: `${j.operations.filter((o) => o.status === "COMPLETED").length}/${j.operations.length}`,
  }));
  return (
    <div>
      <PageHeader title="Jobcards" subtitle="Shop-floor work orders with per-operation task progress"
        actions={<LinkButton href="/jobcards/new" label="New Jobcard" />} />
      <DataTable rows={data} searchKeys={["number", "party", "itemDescription"]} rowHrefPattern="/jobcards/"
        columns={[
          { key: "number", label: "Number", type: "docnum" },
          { key: "date", label: "Date", type: "date" },          { key: "party", label: "Customer" },
          { key: "itemDescription", label: "Job item" },
          { key: "qtyOrdered", label: "Ordered", type: "qty" },          { key: "qtyProduced", label: "Produced", type: "qty" },          { key: "progress", label: "Ops", type: "text" },
          { key: "priority", label: "Priority", type: "status" },
          { key: "status", label: "Status", type: "status" },
        ]} />
    </div>
  );
}
