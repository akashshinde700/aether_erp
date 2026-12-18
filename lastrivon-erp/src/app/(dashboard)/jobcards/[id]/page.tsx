import Link from "next/link";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtDate, fmtQty } from "@/lib/format";
import { effectiveChecklist, computeProgress } from "@/lib/checklist";
import { AttachmentPanel, type Att } from "@/components/AttachmentPanel";
import { ChecklistPanel } from "@/components/ChecklistPanel";
import { NotesPanel } from "@/components/NotesPanel";
import { JobcardAssignPanel } from "@/components/JobcardAssignPanel";
import { AssignmentItem } from "@/components/AssignmentItem";
import { jobcardAccessError, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { OPERATION_TASK_INCLUDE } from "@/server/api/operationTasks";
import { OperationAssignForm, OperationTasksPanel } from "@/components/OperationTasksPanel";

export const dynamic = "force-dynamic";

export default async function JobcardDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageAccess("jobcards");
  const { id } = await params;
  const recordId = posInt(id);
  if (!recordId) notFound();
  const j = await prisma.jobcard.findUnique({
    where: { id: recordId },
    include: {
      party: true, item: true,
      inwardMovement: { select: { id: true, lotBatchNo: true, itemDescription: true } },
      operations: { orderBy: { sequence: "asc" } },
      batches: true,
      assignedOperator: { select: { id: true, name: true } },
      projectEngineer: { select: { id: true, name: true } },
      notes: { orderBy: { createdAt: "desc" }, include: { author: { select: { id: true, name: true } } } },
    },
  });
  if (!j) notFound();

  if (await jobcardAccessError(user, j)) notFound();
  let viewerDepartmentId: number | null = null;
  if (user.role === "DEPARTMENT_HEAD") {
    viewerDepartmentId = user.departmentId ?? null;
    if (!viewerDepartmentId) notFound();
  }
  const restrictOperatorAttachments = user.role === "OPERATOR" && j.assignedOperatorId !== user.id;
  const transaction = j.transactionId ? await prisma.jobworkTransaction.findUnique({
    where: { id: j.transactionId },
    include: { inwardParty: true, outwardParty: true, billToParty: true, originalBillToParty: true },
  }) : null;

  const [attachments, users, departments] = await Promise.all([
    prisma.attachment.findMany({
      where: {
        refType: "JOBCARD",
        refId: j.id,
        ...(viewerDepartmentId ? { assignments: { some: { departmentId: viewerDepartmentId } } } : {}),
        ...(restrictOperatorAttachments ? { assignments: { some: { assignedToId: user.id } } } : {}),
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        filename: true,
        mimeType: true,
        size: true,
        category: true,
        refType: true,
        refId: true,
        uploadedById: true,
        createdAt: true,
        assignments: {
          where: viewerDepartmentId
            ? { departmentId: viewerDepartmentId }
            : restrictOperatorAttachments
              ? { assignedToId: user.id }
              : undefined,
          include: {
            assignedTo: { select: { id: true, name: true, role: true } },
            assignedBy: { select: { id: true, name: true } },
            department: { select: { id: true, name: true } },
          },
        },
      },
    }),
    user.role === "OPERATOR"
      ? Promise.resolve([])
      : prisma.user.findMany({
          where: { isActive: true, ...(viewerDepartmentId ? { departmentId: viewerDepartmentId } : {}) },
          select: { id: true, name: true, role: true, departmentId: true, department: { select: { id: true, name: true } } },
          orderBy: { name: "asc" },
        }),
    prisma.department.findMany({
      where: { isActive: true, ...(user.role === "DEPARTMENT_HEAD" ? { id: viewerDepartmentId ?? -1 } : {}) },
      select: { id: true, name: true }, orderBy: { name: "asc" },
    }),
  ]);

  const cardAssignments = await prisma.assignment.findMany({
    where: {
      attachment: { refType: "JOBCARD", refId: j.id },
      ...(viewerDepartmentId ? { departmentId: viewerDepartmentId } : {}),
      ...(restrictOperatorAttachments ? { assignedToId: user.id } : {}),
    },
    orderBy: { createdAt: "desc" },
    include: {
      attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } },
      department: true,
      assignedBy: { select: { id: true, name: true } },
      assignedTo: { select: { id: true, name: true, role: true } },
      reviewedBy: { select: { id: true, name: true } },
      reviewEvents: { orderBy: { createdAt: "desc" }, take: 30, include: { actor: { select: { id: true, name: true } } } },
    },
  });

  const cardTasks = await prisma.jobcardOperationAssignee.findMany({
    where: { operation: { jobcardId: j.id } },
    orderBy: { createdAt: "asc" },
    include: OPERATION_TASK_INCLUDE,
  });

  const checklist = effectiveChecklist(j.checklist);
  const progress = computeProgress({ ...j, operations: j.operations });
  const canAssignCard = ["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role);
  const canFlowWrite = can(user.role, "jobcardFlow", "write");
  const canWriteCard = can(user.role, "jobcards", "write");
  const operators = users.filter((u) => u.role === "OPERATOR" || u.role === "STAFF");
  const engineers = users.filter((u) => u.role === "PROJECT_ENGINEER");

  const atts: Att[] = attachments as unknown as Att[];

  return (
    <div className="space-y-5">
      <PageHeader title={`Jobcard ${j.number}`} subtitle={`${j.itemDescription} · ${j.party?.name ?? "internal"}`}
        actions={<div className="flex flex-wrap items-center gap-2">
          <LinkButton href={`/jobcards/${j.id}/print`} label="🖨 Print" variant="secondary" />
          <DocActions backHref="/jobcards" actions={[
          { label: "Start jobcard", endpoint: `/api/jobcards/${j.id}/status`, body: { status: "IN_PROGRESS" }, hidden: !canWriteCard || j.status !== "DRAFT", variant: "primary" },
          { label: "Complete project", endpoint: `/api/jobcards/${j.id}/complete`,
            hidden: !canWriteCard || j.status === "COMPLETED" || j.status === "CANCELLED", variant: "success",
            confirm: `Complete this project? Good ${Number(j.qtyProduced)} of ${Number(j.qtyOrdered)}; pending ${Math.max(0, Number(j.qtyOrdered) - Number(j.qtyProduced))}. Existing gate: at least one good batch, all operations/drawings approved, and no open vendor orders.` },
        ]} /></div>} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Badge status={j.status} />
          <Badge status={j.priority} />
          <Badge status={j.workStatus} />
          <span className="ml-auto text-xs font-medium text-indigo-700">{progress}% complete</span>
        </div>
        <DetailGrid items={[
          { label: "Project no.", value: j.projectNumber ?? "-" },
          { label: "Drawing no.", value: j.drawingNumber ?? "-" },
          { label: "Assembly no.", value: j.assemblyNumber ?? "-" },
          { label: "Date", value: fmtDate(j.date) },
          { label: "Transaction", value: transaction ? <Link href={`/jobwork-transactions/${transaction.id}`} className="text-indigo-700 hover:underline">{transaction.number}</Link> : "-" },
          { label: "Inward Party / ID", value: `${transaction?.inwardParty.name ?? j.party?.name ?? "-"} · ${j.inwardMovementId ? `#${j.inwardMovementId}` : "-"}` },
          { label: "Outward Party", value: transaction?.outwardParty.name ?? "-" },
          { label: "Bill To / Original Party", value: `${transaction?.billToParty.name ?? "-"} / ${transaction?.originalBillToParty.name ?? "-"}` },
          { label: "Lot / Batch", value: j.lotBatchNo ?? j.inwardMovement?.lotBatchNo ?? "-" },
          { label: "Item", value: j.item ? `${j.item.code} · ${j.item.name}` : "-" },
          { label: "Qty ordered", value: fmtQty(Number(j.qtyOrdered)) },
          { label: "Good qty produced", value: <span className="font-bold text-indigo-700">{fmtQty(Number(j.qtyProduced))}</span> },
          { label: "Cumulative rejected output", value: fmtQty(Number(j.qtyRejected)) },
          { label: "Good qty pending", value: <span className={Number(j.qtyProduced) < Number(j.qtyOrdered) ? "font-semibold text-amber-700" : "font-semibold text-emerald-700"}>{fmtQty(Math.max(0, Number(j.qtyOrdered) - Number(j.qtyProduced)))}</span> },
          { label: "Start / end", value: `${j.startDate ? fmtDate(j.startDate) : "-"} → ${j.endDate ? fmtDate(j.endDate) : "-"}` },
          { label: "Operator", value: j.assignedOperator?.name ?? "unassigned" },
          { label: "Project engineer", value: j.projectEngineer?.name ?? "unassigned" },
          { label: "Batches", value: j.batches.length ? j.batches.map((b) => b.number).join(", ") : "-" },
        ]} />
        {j.remarks && <p className="mt-3 text-sm text-slate-500">{j.remarks}</p>}
      </div>

      <ChecklistPanel jobcardId={j.id} checklist={checklist} workStatus={j.workStatus} canEdit={j.status !== "COMPLETED" && j.status !== "CANCELLED"} />

      {canAssignCard && (
        <JobcardAssignPanel jobcardId={j.id} currentOperatorId={j.assignedOperatorId} currentEngineerId={j.projectEngineerId}
          operators={operators} engineers={engineers} />
      )}

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          Project files — assembly / subassembly / subpart drawings
        </div>
        <div className="p-4">
          <AttachmentPanel jobcardId={j.id} attachments={atts} users={users}
            viewer={{ id: user?.id ?? 0, role: user?.role ?? "STAFF" }}
            canUpload={j.status !== "COMPLETED" && j.status !== "CANCELLED" && ["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user?.role ?? "")} />
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          Drawing assignments — project engineer → department head → operator
        </div>
        <div className="divide-y divide-slate-50">
          {cardAssignments.length === 0 && (
            <p className="px-4 py-6 text-sm text-slate-400">
              No drawing assignments yet — upload a drawing above and use its <span className="font-medium text-slate-600">Assign</span> button to hand it down the chain.
            </p>
          )}
          {cardAssignments.map((a) => (
            <AssignmentItem key={a.id} a={a} viewerId={user.id} />
          ))}
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Operations — task progress</div>
        <div className="divide-y divide-slate-50">
          {j.operations.length === 0 && <p className="px-4 py-6 text-sm text-slate-400">No operations on this jobcard.</p>}
          {j.operations.map((o) => {
            const tasks = cardTasks.filter((task) => task.operationId === o.id);
            const canReview = ["ADMIN", "MANAGER"].includes(user.role)
              || (user.role === "PROJECT_ENGINEER" && j.projectEngineerId === user.id)
              || (user.role === "DEPARTMENT_HEAD" && o.departmentId === viewerDepartmentId);
            const canAssign = canFlowWrite && ["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role);
            const openCard = j.status !== "COMPLETED" && j.status !== "CANCELLED";
            return (
              <div key={o.id} className="space-y-3 px-4 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-xs font-bold text-slate-600">{o.sequence}</span>
                  <div className="min-w-40">
                    <div className="text-sm font-medium text-slate-800">{o.processName}</div>
                    <div className="text-xs text-slate-400">
                      {o.machineName ?? "any machine"} · {o.assignedTo ?? (tasks.length ? `${tasks.length} assigned operator(s)` : "unassigned")} · est {o.estimatedHours ? `${o.estimatedHours}h` : "-"}
                      {o.startedAt ? ` · started ${fmtDate(o.startedAt)}` : ""}{o.completedAt ? ` · done ${fmtDate(o.completedAt)}` : ""}
                    </div>
                  </div>
                  <div className="ml-auto flex items-center gap-2">
                    <Badge status={o.status} />
                    {canFlowWrite && openCard && tasks.length === 0 && o.status === "NOT_STARTED" && <OpActions opId={o.id} jobcardId={j.id} nextStatuses={["IN_PROGRESS"]} />}
                    {canFlowWrite && openCard && tasks.length === 0 && o.status === "IN_PROGRESS" && <OpActions opId={o.id} jobcardId={j.id} nextStatuses={["COMPLETED", ...(["ADMIN", "MANAGER"].includes(user.role) ? ["SKIPPED"] : [])]} />}
                  </div>
                </div>
                {o.instructions && <p className="text-xs text-slate-500">{o.instructions}</p>}
                {!!tasks.length && <OperationTasksPanel tasks={tasks} viewerId={user.id} canReview={canReview} />}
                {canAssign && openCard && <OperationAssignForm jobcardId={j.id} operationId={o.id} users={users} departments={departments} fixedDepartmentId={user.role === "DEPARTMENT_HEAD" ? viewerDepartmentId : null} />}
              </div>
            );
          })}
        </div>
      </div>

      <NotesPanel jobcardId={j.id} notes={j.notes} />
    </div>
  );
}

function OpActions({ opId, jobcardId, nextStatuses }: { opId: number; jobcardId: number; nextStatuses: string[] }) {
  const labels: Record<string, string> = { IN_PROGRESS: "Start", COMPLETED: "Complete", SKIPPED: "Skip", NOT_STARTED: "Start" };
  return (
    <DocActions actions={nextStatuses.map((st) => ({
      label: labels[st] ?? st,
      endpoint: `/api/jobcards/${jobcardId}/operations/${opId}/status`,
      body: { status: st },
      variant: st === "COMPLETED" ? "success" : st === "SKIPPED" ? "danger" : "secondary",
      prompt: st === "SKIPPED" ? { key: "reason", message: "Reason for skipping this operation (required for audit)", required: true } : undefined,
      confirm: st === "COMPLETED" ? `Mark operation ${opId} complete?` : st === "SKIPPED" ? "Skip this operation? A reason and manager approval are required." : undefined,
    }))} />
  );
}
