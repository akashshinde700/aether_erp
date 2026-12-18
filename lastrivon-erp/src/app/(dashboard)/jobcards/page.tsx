import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { can } from "@/lib/permissions";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { jobcardIsPending } from "@/lib/jobworkTransaction";

export const dynamic = "force-dynamic";

export default async function JobcardsPage() {
  // Enforce the same row scope as GET /api/jobcards (OPERATOR, PROJECT_ENGINEER, DEPARTMENT_HEAD).
  const user = await requirePageAccess("jobcards");
  const where = await jobcardWhereForUser(user);
  const [rows, parties] = await Promise.all([
    prisma.jobcard.findMany({
      where, orderBy: { id: "desc" },
      include: {
        party: true, operations: { include: { assignees: { select: { status: true } } } },
        transaction: { select: { id: true, number: true, inwardParty: { select: { name: true } }, outwardParty: { select: { name: true } }, billToParty: { select: { name: true } }, originalBillToParty: { select: { name: true } } } },
        inwardMovement: { select: { id: true, itemDescription: true, lotBatchNo: true } },
      },
    }),
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const data = rows.map((j) => {
    const pending = jobcardIsPending({
      id: j.id, number: j.number, status: j.status, workStatus: j.workStatus,
      qtyOrdered: Number(j.qtyOrdered), qtyProduced: Number(j.qtyProduced), inwardMovementId: j.inwardMovementId,
      operations: j.operations.map((operation) => ({ status: operation.status })),
      operationTasks: j.operations.flatMap((operation) => operation.assignees.map((task) => ({ status: task.status }))),
    });
    return {
      id: j.id, number: j.number, date: j.date.toISOString(), party: j.party?.name ?? "-", partyFilter: String(j.partyId ?? ""),
      transaction: j.transaction?.number ?? "-", inwardParty: j.transaction?.inwardParty.name ?? j.party?.name ?? "-",
      outwardParty: j.transaction?.outwardParty.name ?? "-", billToParty: j.transaction?.billToParty.name ?? "-", originalParty: j.transaction?.originalBillToParty.name ?? "-",
      inwardId: j.inwardMovementId ? `#${j.inwardMovementId}` : "-", lotBatchNo: j.lotBatchNo ?? j.inwardMovement?.lotBatchNo ?? "-",
      itemDescription: j.itemDescription, qtyOrdered: Number(j.qtyOrdered),
      qtyProduced: Number(j.qtyProduced), pendingQty: Math.max(0, Number(j.qtyOrdered) - Number(j.qtyProduced)),
      status: j.status, pendingStatus: pending ? "PENDING" : "COMPLETED", priority: j.priority,
      opsDone: j.operations.filter((o) => o.status === "COMPLETED").length, opsTotal: j.operations.length,
      progress: `${j.operations.filter((o) => o.status === "COMPLETED").length}/${j.operations.length}`,
    };
  });
  return (
    <div>
      <PageHeader title="Jobcards" subtitle="Shop-floor work orders with actual quantity, operation and approval gates · linked cards retain their original Inward Party"
        actions={can(user.role, "jobcards", "write") ? <LinkButton href="/jobcards/new" label="New Jobcard" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "party", "itemDescription", "transaction", "inwardParty", "outwardParty", "billToParty"]} rowHrefPattern="/jobcards/" dateRangeKey="date"
        filters={[
          { key: "partyFilter", label: "Party", options: parties.map((party) => ({ value: String(party.id), label: party.name })) },
          { key: "status", label: "Job Card Status", options: ["DRAFT", "IN_PROGRESS", "ON_HOLD", "COMPLETED", "CANCELLED"].map((value) => ({ value, label: value.replace(/_/g, " ") })) },
          { key: "pendingStatus", label: "Pending Status", options: [{ value: "PENDING", label: "Pending" }, { value: "COMPLETED", label: "Completed" }] },
        ]}
        columns={[
          { key: "number", label: "Number", type: "docnum" }, { key: "date", label: "Date", type: "date" },
          { key: "transaction", label: "Transaction" }, { key: "inwardParty", label: "Inward Party" }, { key: "outwardParty", label: "Outward Party" }, { key: "billToParty", label: "Bill To Party" }, { key: "originalParty", label: "Original Party" },
          { key: "inwardId", label: "Inward ID" }, { key: "lotBatchNo", label: "Lot/Batch" }, { key: "itemDescription", label: "Job item" },
          { key: "qtyOrdered", label: "Ordered", type: "qty" }, { key: "qtyProduced", label: "Produced", type: "qty" }, { key: "pendingQty", label: "Qty Pending", type: "qty" }, { key: "progress", label: "Ops", type: "text" },
          { key: "priority", label: "Priority", type: "status" }, { key: "status", label: "Status", type: "status" }, { key: "pendingStatus", label: "Job Card Pending", type: "status" },
        ]} />
    </div>
  );
}
