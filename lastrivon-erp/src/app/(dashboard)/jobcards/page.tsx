import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { PageHeader, LinkButton } from "@/components/ui";
import { canCreateJobcard } from "@/lib/permissions";
import { jobcardWhereForUser, requirePageAccess } from "@/lib/scoping";
import { jobcardIsPending } from "@/lib/jobworkTransaction";
import { businessDay } from "@/lib/format";

export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const DAY_MS = 86_400_000;
const OPEN_STATUSES = ["DRAFT", "IN_PROGRESS", "ON_HOLD"];
const STATUSES = ["DRAFT", "IN_PROGRESS", "ON_HOLD", "COMPLETED", "CANCELLED"];
/** Due filter (?due=): open jobcards past their end date, or ending within 14 days (as on the dashboards). */
const DUE_OPTIONS = [
  { value: "OVERDUE", label: "Overdue" },
  { value: "DUE_SOON", label: "Due in 14 days" },
];
/** Round 3 · B6 release filter (?released=): released, or running from before releases were tracked. */
const RELEASE_OPTIONS = [
  { value: "RELEASED", label: "Released" },
  { value: "NOT_RELEASED", label: "Not released" },
];

/** This list's URL with some params replaced (string) or removed (null); the rest are kept. */
function listHref(sp: Search, patch: Record<string, string | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k in patch || v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) qs.append(k, one);
  }
  for (const [k, v] of Object.entries(patch)) if (v !== null) qs.set(k, v);
  const s = qs.toString();
  return s ? `/jobcards?${s}` : "/jobcards";
}

export default async function JobcardsPage({ searchParams }: { searchParams: Promise<Search> }) {
  // Enforce the same row scope as GET /api/jobcards (OPERATOR, PROJECT_ENGINEER, DEPARTMENT_HEAD).
  const user = await requirePageAccess("jobcards");
  const sp = await searchParams;
  // Dashboard links: ?status=ON_HOLD etc. pre-filter the Status filter, ?due=OVERDUE the Due filter.
  // "overdue" is not a jobcard status, so ?status=OVERDUE means ?due=OVERDUE; lower-case / spaced
  // values are made canonical. Unknown values stay as they are and the table ignores them.
  const rawStatus = (first(sp.status) ?? "").trim();
  const rawDue = (first(sp.due) ?? "").trim();
  const statusKey = rawStatus.toUpperCase().replace(/[\s-]+/g, "_");
  const dueKey = rawDue.toUpperCase().replace(/[\s-]+/g, "_");
  const isDue = (v: string | null) => DUE_OPTIONS.some((o) => o.value === v);
  const status = !rawStatus || isDue(statusKey) ? null : STATUSES.includes(statusKey) ? statusKey : rawStatus;
  let due = !rawDue ? null : isDue(dueKey) ? dueKey : rawDue;
  if (isDue(statusKey) && !isDue(due)) due = statusKey;
  if (status !== (rawStatus || null) || due !== (rawDue || null)) redirect(listHref(sp, { status, due }));

  const where = await jobcardWhereForUser(user);
  const [rows, parties] = await Promise.all([
    prisma.jobcard.findMany({
      where, orderBy: { id: "desc" },
      include: {
        party: true, operations: { include: { assignees: { select: { status: true } } } },
        transaction: { select: { id: true, number: true, inwardParty: { select: { name: true } }, outwardParty: { select: { name: true } }, billToParty: { select: { name: true } }, originalBillToParty: { select: { name: true } } } },
        inwardMovement: { select: { id: true, itemDescription: true, lotBatchNo: true } },
        project: { select: { code: true } },
      },
    }),
    prisma.party.findMany({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  // Same cut-offs as the home / manufacturing dashboards: end date before today's business day is overdue.
  const today = businessDay().getTime();
  const soon = today + 14 * DAY_MS;
  const data = rows.map((j) => {
    const pending = jobcardIsPending({
      id: j.id, number: j.number, status: j.status, workStatus: j.workStatus,
      qtyOrdered: Number(j.qtyOrdered), qtyProduced: Number(j.qtyProduced), inwardMovementId: j.inwardMovementId,
      operations: j.operations.map((operation) => ({ status: operation.status })),
      operationTasks: j.operations.flatMap((operation) => operation.assignees.map((task) => ({ status: task.status }))),
    });
    const end = j.endDate ? j.endDate.getTime() : null;
    const open = OPEN_STATUSES.includes(j.status);
    const due = !open || end === null ? "" : end < today ? "OVERDUE" : end <= soon ? "DUE_SOON" : "";
    // Same rule as isWorkOrderReleased (server/api/workOrders.ts): an explicit release, or work already running.
    const started = j.operations.some((o) => o.status !== "NOT_STARTED" || o.startedAt);
    const released = j.status === "CANCELLED" ? "-"
      : j.releasedAt || j.status === "IN_PROGRESS" || j.status === "COMPLETED" || (j.status === "ON_HOLD" && started) ? "RELEASED" : "NOT_RELEASED";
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
      endDate: j.endDate, due, released, project: j.project?.code ?? "-",
    };
  });
  return (
    <div>
      <PageHeader title="Jobcards" subtitle="Shop-floor work orders with actual quantity, operation and approval gates · linked cards retain their original Inward Party"
        actions={canCreateJobcard(user.role) ? <LinkButton href="/jobcards/new" label="New Jobcard" /> : undefined} />
      <DataTable rows={data} searchKeys={["number", "party", "itemDescription", "transaction", "inwardParty", "outwardParty", "billToParty"]} rowHrefPattern="/jobcards/" dateRangeKey="date"
        filters={[
          { key: "partyFilter", label: "Party", options: parties.map((party) => ({ value: String(party.id), label: party.name })) },
          { key: "status", label: "Job Card Status", options: STATUSES.map((value) => ({ value, label: value.replace(/_/g, " ") })) },
          { key: "pendingStatus", label: "Pending Status", options: [{ value: "PENDING", label: "Pending" }, { value: "COMPLETED", label: "Completed" }] },
          { key: "due", label: "Due", options: DUE_OPTIONS },
          { key: "released", label: "Release", options: RELEASE_OPTIONS },
        ]}
        columns={[
          { key: "number", label: "Number", type: "docnum" }, { key: "date", label: "Date", type: "date" },
          { key: "transaction", label: "Transaction" }, { key: "inwardParty", label: "Inward Party" }, { key: "outwardParty", label: "Outward Party" }, { key: "billToParty", label: "Bill To Party" }, { key: "originalParty", label: "Original Party" },
          { key: "inwardId", label: "Inward ID" }, { key: "lotBatchNo", label: "Lot/Batch" }, { key: "itemDescription", label: "Job item" }, { key: "project", label: "Project" },
          { key: "qtyOrdered", label: "Ordered", type: "qty" }, { key: "qtyProduced", label: "Produced", type: "qty" }, { key: "pendingQty", label: "Qty Pending", type: "qty" }, { key: "progress", label: "Ops", type: "text" },
          { key: "endDate", label: "Target end", type: "date" },
          { key: "priority", label: "Priority", type: "status" }, { key: "status", label: "Status", type: "status" }, { key: "released", label: "Released", type: "status" }, { key: "pendingStatus", label: "Job Card Pending", type: "status" },
        ]} />
    </div>
  );
}
