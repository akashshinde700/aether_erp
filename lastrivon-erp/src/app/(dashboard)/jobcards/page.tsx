import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { can } from "@/lib/permissions";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";

export const dynamic = "force-dynamic";

export default async function JobcardsPage() {
  // Enforce the same row scope as GET /api/jobcards (OPERATOR, PROJECT_ENGINEER, DEPARTMENT_HEAD).
  const user = await requirePageAccess("jobcards");
  const where = await jobcardWhereForUser(user);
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
        actions={can(user.role, "jobcards", "write") ? <LinkButton href="/jobcards/new" label="New Jobcard" /> : undefined} />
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
