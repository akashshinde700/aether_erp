import { requirePageAccess } from "@/lib/scoping";
import { prisma } from "@/lib/db";
import { DocForm } from "@/components/DocForm";

export const dynamic = "force-dynamic";

export default async function NewJobcardPage() {
  await requirePageAccess("jobcards", "write");
  const [parties, items, users, processes, machines, transactions] = await Promise.all([
    prisma.party.findMany({ where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" } }),
    prisma.item.findMany({ orderBy: { code: "asc" } }),
    prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true, role: true, department: { select: { name: true } } },
      orderBy: { name: "asc" },
    }),
    prisma.process.findMany({ where: { }, orderBy: { name: "asc" }, select: { name: true } }),
    prisma.machine.findMany({ where: { status: "ACTIVE" }, orderBy: { name: "asc" }, select: { name: true } }),
    prisma.jobworkTransaction.findMany({
      where: { cancelledAt: null }, orderBy: { id: "desc" }, take: 100,
      include: { inwardParty: { select: { id: true, name: true } }, inwardMovements: { where: { kind: "IN" }, orderBy: { id: "asc" } } },
    }),
  ]);
  // Operators first; Staff are allowed by the API but listed after, with their role shown.
  const operators = users
    .filter((u) => u.role === "OPERATOR" || u.role === "STAFF")
    .sort((a, b) => Number(a.role !== "OPERATOR") - Number(b.role !== "OPERATOR"));
  const engineers = users.filter((u) => u.role === "PROJECT_ENGINEER");
  const inwardOptions = transactions.flatMap((transaction) => transaction.inwardMovements.map((movement) => ({
    value: movement.id,
    label: `#${movement.id} · ${transaction.number} · ${transaction.inwardParty.name} · ${movement.itemDescription} · ${movement.lotBatchNo ?? "no lot"}`,
  })));

  return (
    <DocForm title="New Jobcard" subtitle="Project with operator + project-engineer assignment, operations and drawing attachments"
      endpoint="/api/jobcards" successBase="/jobcards" back="/jobcards" taxMode="plain"
      parties={parties.map((p) => ({ id: p.id, name: p.name, stateCode: p.stateCode }))}
      items={items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: Number(i.saleRate ?? 0), purchaseRate: Number(i.purchaseRate ?? 0), gstRate: Number(i.gstRate) }))}
      headers={[
        { key: "date", label: "Date", type: "date", required: true },
        { key: "transactionId", label: "Jobwork transaction", type: "select", hint: "Optional — pick when this job works on customer-supplied material; it links inward, outward and billing together.", opts: [{ value: "", label: "— Not linked (internal job) —" }, ...transactions.map((transaction) => ({ value: transaction.id, label: `${transaction.number} · Inward ${transaction.inwardParty.name}` }))] },
        { key: "inwardMovementId", label: "Material inward row", type: "select", hint: "Which received-material row this jobcard consumes. Required when a jobwork transaction is selected.", opts: [{ value: "", label: "— Select exact IN row —" }, ...inwardOptions] },
        { key: "partyId", label: "Customer", type: "select", hint: "Party whose job/material we are working on.", opts: parties.map((p) => ({ value: p.id, label: p.name })) },
        { key: "itemId", label: "Item", type: "select", opts: items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` })) },
        { key: "lotBatchNo", label: "Lot / Batch ID", type: "text", placeholder: "Must match linked Inward lot when present" },
        { key: "itemDescription", label: "Job description", type: "text", placeholder: "Flange DN50 machining lot", required: true },
        { key: "qtyOrdered", label: "Qty ordered", type: "number", required: true },
        { key: "priority", label: "Priority", type: "select", defaultValue: "MEDIUM",
          opts: [{ value: "LOW", label: "Low" }, { value: "MEDIUM", label: "Medium" }, { value: "HIGH", label: "High" }, { value: "URGENT", label: "Urgent" }] },
        { key: "projectNumber", label: "Project number", type: "text", placeholder: "PRJ-2026-014" },
        { key: "drawingNumber", label: "Drawing number", type: "text", placeholder: "DRG-A-4582" },
        { key: "assemblyNumber", label: "Assembly number", type: "text", placeholder: "ASM-07" },
        { key: "startDate", label: "Start date", type: "date" },
        { key: "endDate", label: "Target end date", type: "date" },
        { key: "assignedOperatorId", label: "Assigned operator", type: "select",
          opts: [{ value: "", label: "— unassigned —" }, ...operators.map((u) => ({ value: u.id, label: `${u.name} · ${u.role === "OPERATOR" ? "operator" : "staff"}${u.department ? ` (${u.department.name})` : ""}` }))] },
        { key: "projectEngineerId", label: "Project engineer", type: "select",
          opts: [{ value: "", label: "— unassigned —" }, ...engineers.map((u) => ({ value: u.id, label: u.name }))] },
        { key: "remarks", label: "Remarks", type: "textarea", wide: true },
      ]}
      lineCols={[
        { key: "processName", label: "Operation (process)", kind: "text", placeholder: "OD Turning", suggest: processes.map((p) => p.name) },
        { key: "machineName", label: "Machine", kind: "text", placeholder: "CNC Vertical Mill VMC-850", suggest: machines.map((m) => m.name) },
        { key: "assignedTo", label: "Operator", kind: "text", suggest: operators.map((o) => o.name) },
        { key: "estimatedHours", label: "Est. hours", kind: "number" },
      ]}
      lineInit={{ processName: "", machineName: "", assignedTo: "", estimatedHours: "" }}
    />
  );
}
