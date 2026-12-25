import Link from "next/link";
import { posInt } from "@/lib/api";
import { prisma } from "@/lib/db";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { effectiveChecklist, computeWorkProgress } from "@/lib/checklist";
import { ensureAttachmentPageCount, MAX_UPLOAD_MB } from "@/lib/attachments";
import { stageLabel } from "@/lib/processStages";
import { AttachmentPanel, type Att } from "@/components/AttachmentPanel";
import { AuditHistory } from "@/components/AuditHistory";
import { ChecklistPanel } from "@/components/ChecklistPanel";
import { NotesPanel } from "@/components/NotesPanel";
import { JobcardAssignPanel } from "@/components/JobcardAssignPanel";
import { AssignmentItem, type AssignmentOutput } from "@/components/AssignmentItem";
import { jobcardAccessError, jobcardWriteAccessError, requirePageAccess } from "@/lib/scoping";
import { can } from "@/lib/permissions";
import { OPERATION_TASK_INCLUDE } from "@/server/api/operationTasks";
import { loadProcesses } from "@/server/api/processes";
import { jobcardActivity, jobcardReadiness } from "@/server/api/ext/jobcards";
import { OperationAssignForm, OperationTasksPanel } from "@/components/OperationTasksPanel";
import { ReadinessPanel } from "@/components/jobcard/ReadinessPanel";
import { RevertButton } from "@/components/jobcard/RevertButton";
import { ActivityTimeline } from "@/components/jobcard/ActivityTimeline";
import { AddOperationForm } from "@/components/jobcard/AddOperationForm";
import { ApplyRoutingButton } from "@/components/routing/ApplyRoutingButton";
import { WorkOrderPanel } from "@/components/jobcard/WorkOrderPanel";
import { CancelJobcardButton } from "@/components/jobcard/CancelJobcardButton";
import { cancelBlocker, workOrderReleaseView } from "@/server/api/workOrders";
import { operationExecutionView } from "@/server/api/operationEntries";
import { blockerMessage } from "@/lib/opSequence";
import { QC_DERIVED_LABELS, type QcDerivedStatus } from "@/lib/qcGate/meta";
import { OperationStatusActions } from "@/components/jobcard/OperationStatusActions";
import { OperationEntryPanel } from "@/components/jobcard/OperationEntryPanel";
import { Lock } from "lucide-react";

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
      operations: {
        orderBy: { sequence: "asc" },
        include: { department: { select: { id: true, name: true } }, workCenter: { select: { code: true } } },
      },
      batches: true,
      // Round 3 · B6 work-order links: BOM (FK), project, sales order line, MRP run.
      bom: { select: { id: true, code: true, revision: true, status: true, isActive: true } },
      project: { select: { id: true, code: true, name: true } },
      salesOrderLine: { select: { id: true, salesOrder: { select: { id: true, number: true } } } },
      mrpLines: { select: { run: { select: { id: true, number: true } } }, take: 1 },
      assignedOperator: { select: { id: true, name: true } },
      projectEngineer: { select: { id: true, name: true } },
      completedBy: { select: { id: true, name: true } },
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
  // Mirrors listAttachments: a PE who is neither the project owner nor its operator
  // only sees the drawings (and assignments) handed to them.
  const restrictEngineerAttachments = user.role === "PROJECT_ENGINEER"
    && j.projectEngineerId !== user.id && j.assignedOperatorId !== user.id;
  const openCard = j.status !== "COMPLETED" && j.status !== "CANCELLED";

  // Lazy page-count backfill for drawings uploaded before page counting existed.
  const uncounted = await prisma.attachment.findMany({
    where: { refType: "JOBCARD", refId: j.id, pageCount: null, mimeType: "application/pdf" },
    select: { id: true, mimeType: true, storedName: true, pageCount: true },
    take: 25,
  });
  const backfilled = new Map<number, number | null>();
  for (const row of uncounted) backfilled.set(row.id, await ensureAttachmentPageCount(row, prisma));

  const transaction = j.transactionId ? await prisma.jobworkTransaction.findUnique({
    where: { id: j.transactionId },
    include: { inwardParty: true, outwardParty: true, billToParty: true, originalBillToParty: true },
  }) : null;

  const [attachments, users, departments, cardAssignments, allAssignments] = await Promise.all([
    prisma.attachment.findMany({
      where: {
        refType: "JOBCARD",
        refId: j.id,
        ...(viewerDepartmentId ? { assignments: { some: { departmentId: viewerDepartmentId } } } : {}),
        ...(restrictOperatorAttachments ? { assignments: { some: { assignedToId: user.id } } } : {}),
        ...(restrictEngineerAttachments ? { assignments: { some: { assignedToId: user.id, status: { not: "CANCELLED" } } } } : {}),
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true, filename: true, mimeType: true, size: true, pageCount: true, category: true,
        refType: true, refId: true, uploadedById: true, createdAt: true,
        assignments: {
          where: viewerDepartmentId
            ? { departmentId: viewerDepartmentId }
            : restrictOperatorAttachments
              ? { assignedToId: user.id }
              : restrictEngineerAttachments
                ? { assignedToId: user.id, status: { not: "CANCELLED" } }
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
    prisma.assignment.findMany({
      where: {
        attachment: { refType: "JOBCARD", refId: j.id },
        ...(viewerDepartmentId ? { departmentId: viewerDepartmentId } : {}),
        ...(restrictOperatorAttachments ? { assignedToId: user.id } : {}),
        ...(restrictEngineerAttachments ? { OR: [{ assignedToId: user.id }, { assignedById: user.id }] } : {}),
      },
      orderBy: { createdAt: "desc" },
      include: {
        attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true, pageCount: true } },
        department: true,
        assignedBy: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, role: true } },
        reviewedBy: { select: { id: true, name: true } },
        reviewEvents: { orderBy: { createdAt: "desc" }, take: 30, include: { actor: { select: { id: true, name: true } } } },
      },
    }),
    // Unscoped, for progress and the revert dialog only (never rendered row by row).
    prisma.assignment.findMany({
      where: { attachment: { refType: "JOBCARD", refId: j.id }, status: { not: "CANCELLED" } },
      select: { id: true, status: true, parentAssignmentId: true, departmentId: true, department: { select: { id: true, name: true } } },
    }),
  ]);

  const outputs = cardAssignments.length
    ? await prisma.attachment.findMany({
        where: { refType: "ASSIGNMENT", refId: { in: cardAssignments.map((a) => a.id) } },
        select: { id: true, filename: true, refId: true },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const outputsByAssignment = new Map<number, AssignmentOutput[]>();
  for (const file of outputs) outputsByAssignment.set(file.refId, [...(outputsByAssignment.get(file.refId) ?? []), { id: file.id, filename: file.filename }]);

  const cardTasks = await prisma.jobcardOperationAssignee.findMany({
    // Same visibility rules as the card's drawings: a DH sees their department's
    // operations, and an operator or PE who doesn't own the card sees only their own tasks.
    where: {
      operation: { jobcardId: j.id, ...(viewerDepartmentId ? { departmentId: viewerDepartmentId } : {}) },
      ...(restrictOperatorAttachments || restrictEngineerAttachments ? { userId: user.id } : {}),
    },
    orderBy: { createdAt: "asc" },
    include: OPERATION_TASK_INCLUDE,
  });

  // Unscoped head-count per operation: drives the "assigned operator(s)" label and
  // hides operation-level status buttons while any task exists, whoever can see it.
  const taskCounts = new Map(
    (await prisma.jobcardOperationAssignee.groupBy({
      by: ["operationId"],
      where: { operation: { jobcardId: j.id } },
      _count: { _all: true },
    })).map((g) => [g.operationId, g._count._all]),
  );

  const canAssignCard = ["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role);
  const canFlowWrite = can(user.role, "jobcardFlow", "write");
  const canWriteCard = can(user.role, "jobcards", "write") && !jobcardWriteAccessError(user, j);
  const isManagerRole = user.role === "ADMIN" || user.role === "MANAGER";
  const canAddTasks = canFlowWrite && openCard
    && (["ADMIN", "MANAGER", "STAFF", "DEPARTMENT_HEAD"].includes(user.role) || (user.role === "PROJECT_ENGINEER" && j.projectEngineerId === user.id));
  const operators = users.filter((u) => u.role === "OPERATOR" || u.role === "STAFF");
  const engineers = users.filter((u) => u.role === "PROJECT_ENGINEER");

  const [readiness, activity, processes, release, cancelBlock, execution] = await Promise.all([
    jobcardReadiness(prisma, j.id),
    jobcardActivity(user, j.id, "all", 150),
    canAddTasks ? loadProcesses({ activeOnly: true, departmentId: viewerDepartmentId }) : Promise.resolve([]),
    workOrderReleaseView(user, j.id),
    canWriteCard && openCard ? cancelBlocker(prisma, j.id) : Promise.resolve(null),
    // Round 3 · B7: op refs, quantity flow, sequence locks and in-process inspections.
    operationExecutionView(prisma, j.id),
  ]);
  const execById = new Map(execution.ops.map((row) => [row.id, row]));
  // Round 3 · B6: with "Require work-order release" on, an unreleased jobcard can't be started.
  const releaseGate = release.flags.requireWorkOrderRelease && !release.released;

  // Progress: operations + leaf drawing work (assignments nobody delegated further).
  const parents = new Set(allAssignments.map((a) => a.parentAssignmentId).filter((value): value is number => value !== null));
  const leaves = allAssignments.filter((a) => !parents.has(a.id));
  const progress = computeWorkProgress(j, leaves);
  const checklist = effectiveChecklist(j.checklist);

  // Departments whose submitted / approved drawing work a revert can reopen.
  const reopenable = new Map<number, string>();
  for (const a of allAssignments) {
    if (a.parentAssignmentId === null && a.department && ["SUBMITTED", "COMPLETED"].includes(a.status)) reopenable.set(a.department.id, a.department.name);
  }

  // BOM the job was planned from: the Jobcard.bomId link (round 3), else the "BOM" note written at creation.
  const bomNote = j.notes.find((note) => note.kind === "BOM");
  const bomCode = !j.bom && bomNote ? /^Planned from BOM (.+?) — /.exec(bomNote.body)?.[1] ?? null : null;
  const bom = j.bom ?? (bomCode ? await prisma.bom.findUnique({ where: { code: bomCode }, select: { id: true, code: true, revision: true, status: true, isActive: true } }) : null);
  const mrpRun = j.mrpLines[0]?.run ?? null;
  const salesOrder = j.salesOrderLine?.salesOrder ?? null;
  const canQuality = can(user.role, "quality", "write");
  const canRouteOps = can(user.role, "routing", "write") && can(user.role, "jobcards", "write")
    && !["COMPLETED", "CANCELLED"].includes(j.status) && jobcardWriteAccessError(user, j) === null;

  const atts: Att[] = attachments.map((a) => ({
    ...a,
    pageCount: a.pageCount ?? backfilled.get(a.id) ?? null,
  }));
  const pending = Math.max(0, Number(j.qtyOrdered) - Number(j.qtyProduced));

  return (
    <div className="space-y-5">
      <PageHeader title={`Jobcard ${j.number}`} subtitle={`${j.itemDescription} · ${j.party?.name ?? "internal"}`}
        actions={<div className="flex flex-wrap items-center gap-2">
          <LinkButton href={`/jobcards/${j.id}/print`} label="🖨 Print" variant="secondary" />
          {canQuality && <LinkButton href={`/quality/new?jobcardId=${j.id}`} label="Start inspection" variant="secondary" />}
          {canQuality && <LinkButton href={`/quality-templates/ncr?create=1&jobcardId=${j.id}`} label="Raise NCR" variant="secondary" />}
          {canWriteCard && openCard && <CancelJobcardButton jobcardId={j.id} number={j.number} blocker={cancelBlock} />}
          {can(user.role, "delivery-challans", "write") && (
            <LinkButton href={`/delivery-challans/new?jobcardId=${j.id}`} label="Delivery challan" variant="secondary" />
          )}
          {isManagerRole && j.status === "COMPLETED" && <RevertButton jobcardId={j.id} departments={[...reopenable.entries()].map(([value, name]) => ({ id: value, name }))} />}
          <DocActions backHref="/jobcards" actions={[
            { label: "Start jobcard", endpoint: `/api/jobcards/${j.id}/status`, body: { status: "IN_PROGRESS" }, hidden: !canWriteCard || j.status !== "DRAFT" || releaseGate, variant: "primary" },
          ]} /></div>} />

      <div className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Badge status={j.status} />
          <Badge status={j.priority} />
          <Badge status={j.workStatus} />
          {release.released && <Badge status="RELEASED" label={release.releasedAt ? "Released" : "Counts as released"} />}
          {bom && <Link href={`/boms/${bom.id}`} className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700 ring-1 ring-indigo-100 hover:bg-indigo-100">BOM {bom.code} · rev {bom.revision}{bom.status !== "APPROVED" ? ` · ${bom.status.replace(/_/g, " ").toLowerCase()}` : ""}{!bom.isActive ? " · inactive alternate" : ""}</Link>}
          {j.project && (can(user.role, "pm", "read")
            ? <Link href={`/pm/projects/${j.projectId}`} className="rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-700 ring-1 ring-violet-100 hover:bg-violet-100" title={j.project.name}>Project {j.project.code}</Link>
            : <span className="rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-700 ring-1 ring-violet-100" title={j.project.name}>Project {j.project.code}</span>)}
          {salesOrder && (can(user.role, "sales-orders", "read")
            ? <Link href={`/sales-orders/${salesOrder.id}`} className="rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 ring-1 ring-sky-100 hover:bg-sky-100">Sales order {salesOrder.number}</Link>
            : <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 ring-1 ring-sky-100">Sales order {salesOrder.number}</span>)}
          {mrpRun && (can(user.role, "mrp", "read")
            ? <Link href={`/mrp/${mrpRun.id}`} className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-700 ring-1 ring-teal-100 hover:bg-teal-100">Planned by MRP {mrpRun.number}</Link>
            : <span className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-700 ring-1 ring-teal-100">Planned by MRP {mrpRun.number}</span>)}
          <span className="ml-auto text-xs font-medium text-indigo-700">{progress.percent}% complete</span>
        </div>
        <div className="mb-4">
          <div className="h-2 overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Jobcard progress">
            <div className={`h-full rounded-full ${progress.percent >= 100 ? "bg-emerald-500" : "bg-indigo-500"}`} style={{ width: `${progress.percent}%` }} />
          </div>
          <p className="mt-1 text-[11px] text-slate-400">
            {progress.basis === "work" ? `${progress.done} of ${progress.total} operations and drawing tasks done`
              : progress.basis === "checklist" ? `${progress.done} of ${progress.total} checklist items ticked`
              : progress.basis === "completed" ? "Project completed" : "Based on the work status until operations or drawing tasks exist"}
          </p>
        </div>
        {j.status === "CANCELLED" && (
          <p className="mb-4 rounded-md bg-slate-100 px-3 py-2 text-sm text-slate-700 ring-1 ring-slate-200">
            Cancelled {j.cancelledAt ? fmtDateTime(j.cancelledAt) : ""}{j.cancelReason ? ` — ${j.cancelReason}` : ""}. A cancelled jobcard can&apos;t be reopened; create a new one if the work comes back.
          </p>
        )}
        {j.status === "COMPLETED" && (
          <p className="mb-4 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 ring-1 ring-emerald-100">
            Completed {j.completedAt ? fmtDateTime(j.completedAt) : ""}{j.completedBy ? ` by ${j.completedBy.name}` : ""}.
            {isManagerRole ? " Use Revert (with a reason) if work has to be reopened." : ""}
          </p>
        )}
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
          { label: "Good qty pending", value: <span className={pending > 0 ? "font-semibold text-amber-700" : "font-semibold text-emerald-700"}>{fmtQty(pending)}</span> },
          { label: "Start / end", value: `${j.startDate ? fmtDate(j.startDate) : "-"} → ${j.endDate ? fmtDate(j.endDate) : "-"}` },
          { label: "Operator", value: j.assignedOperator?.name ?? "unassigned" },
          { label: "Project engineer", value: j.projectEngineer?.name ?? "unassigned" },
          { label: "Batches", value: j.batches.length ? j.batches.map((b) => b.number).join(", ") : "-" },
        ]} />
        {j.remarks && <p className="mt-3 text-sm text-slate-500">{j.remarks}</p>}
      </div>

      {(openCard || release.requirement) && (
        <WorkOrderPanel view={release}
          canSeeRequirement={can(user.role, "material-requirements", "read")}
          canSeeIndent={can(user.role, "requisitions", "read")} />
      )}

      {openCard && (
        <ReadinessPanel jobcardId={j.id} readiness={readiness} canComplete={canWriteCard}
          summary={`Good ${fmtQty(Number(j.qtyProduced))} of ${fmtQty(Number(j.qtyOrdered))}; pending ${fmtQty(pending)}`} />
      )}

      <ChecklistPanel jobcardId={j.id} checklist={checklist} workStatus={j.workStatus} canEdit={openCard} />

      {canAssignCard && (
        <JobcardAssignPanel jobcardId={j.id} currentOperatorId={j.assignedOperatorId} currentEngineerId={j.projectEngineerId}
          operators={operators} engineers={engineers} />
      )}

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          Project files — assembly / sub-assembly / sub-part drawings
        </div>
        <div className="p-4">
          <AttachmentPanel jobcardId={j.id} attachments={atts}
            viewer={{ id: user.id, role: user.role }}
            canUpload={openCard && canWriteCard}
            canAssign={openCard}
            maxUploadMb={MAX_UPLOAD_MB} />
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
          Drawing assignments — project engineer → department head → operator
        </div>
        <div className="divide-y divide-slate-50">
          {cardAssignments.length === 0 && (
            <p className="px-4 py-6 text-sm text-slate-400">
              No drawing assignments yet — upload a drawing above and use its <span className="font-medium text-slate-600">Assign</span> button to hand pages to departments.
            </p>
          )}
          {cardAssignments.map((a) => (
            <AssignmentItem key={a.id} a={{ ...a, outputs: outputsByAssignment.get(a.id) ?? [] }} viewerId={user.id} />
          ))}
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
          <span className="text-sm font-semibold text-slate-800">Operations — task progress</span>
          {releaseGate && openCard && <span className="text-[11px] font-medium text-amber-700">Release the work order before starting operations</span>}
          {execution.sequenceEnforced && j.operations.length > 1 && (
            <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600" title="Company setting: operations run in sequence order">
              <Lock className="h-3 w-3" aria-hidden /> In sequence
            </span>
          )}
          {canRouteOps && <span className="ml-auto"><ApplyRoutingButton jobcardId={j.id} /></span>}
        </div>
        <div className="divide-y divide-slate-50">
          {j.operations.length === 0 && <p className="px-4 py-6 text-sm text-slate-400">No operations on this jobcard yet.</p>}
          {j.operations.map((o) => {
            const tasks = cardTasks.filter((task) => task.operationId === o.id);
            const taskCount = taskCounts.get(o.id) ?? 0;
            const canReview = isManagerRole
              || (user.role === "PROJECT_ENGINEER" && j.projectEngineerId === user.id)
              || (user.role === "DEPARTMENT_HEAD" && o.departmentId === viewerDepartmentId);
            const canAssign = canFlowWrite && ["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role);
            // Round 3 · B7: execution summary (ref, qtyIn, totals, lock, inspection) and who may book output.
            const ex = execById.get(o.id);
            const ownsOp = isManagerRole || user.role === "STAFF"
              || (user.role === "DEPARTMENT_HEAD" && o.departmentId === viewerDepartmentId)
              || (user.role === "PROJECT_ENGINEER" && j.projectEngineerId === user.id)
              || (user.role === "OPERATOR" && (j.assignedOperatorId === user.id || tasks.some((task) => task.userId === user.id)));
            const canBook = canFlowWrite && openCard && ownsOp && !releaseGate
              && (o.status === "IN_PROGRESS" || (o.status === "NOT_STARTED" && taskCount === 0 && !ex?.locked));
            const showEntries = canFlowWrite && ownsOp && (canBook || (ex?.entryCount ?? 0) > 0);
            return (
              <div key={o.id} className="space-y-3 px-4 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-xs font-bold text-slate-600">{o.sequence}</span>
                  <div className="min-w-40">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-slate-800">{o.processName}</span>
                      {ex && <span className="rounded bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 ring-1 ring-slate-200" title="Operation ref">{ex.ref}</span>}
                      {o.stage && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">{stageLabel(o.stage)}</span>}
                      {o.department && <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700">{o.department.name}</span>}
                      <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${o.requiresApproval || o.processId === null ? "bg-indigo-50 text-indigo-700" : "bg-amber-50 text-amber-700"}`}>
                        {o.requiresApproval || o.processId === null ? "DH approves tasks" : "auto-completes on submit"}
                      </span>
                      {(ex?.inspectionRequired ?? o.inspectionRequired) && <span className="rounded bg-orange-50 px-1.5 py-0.5 text-[10px] font-medium text-orange-700">Inspection required</span>}
                      {ex?.inspection && (
                        <Link href={`/quality/${ex.inspection.id}`} className={`rounded px-1.5 py-0.5 text-[10px] font-medium hover:underline ${ex.inspection.cleared ? "bg-emerald-50 text-emerald-700" : ex.inspection.result === "FAIL" ? "bg-rose-50 text-rose-700" : "bg-amber-50 text-amber-700"}`}>
                          {ex.inspection.number} · {QC_DERIVED_LABELS[ex.inspection.derived as QcDerivedStatus] ?? ex.inspection.result}
                        </Link>
                      )}
                    </div>
                    <div className="text-xs text-slate-400">
                      {o.workCenter ? `${o.workCenter.code} · ` : ""}{o.machineName ?? "any machine"} · {o.assignedTo ?? (taskCount ? `${taskCount} assigned operator(s)` : "unassigned")} · est {o.estimatedHours ? `${o.estimatedHours}h` : "-"}
                      {o.plannedStart || o.plannedEnd ? ` · planned ${o.plannedStart ? fmtDate(o.plannedStart) : "?"} → ${o.plannedEnd ? fmtDate(o.plannedEnd) : "?"}` : ""}
                      {o.startedAt ? ` · started ${fmtDate(o.startedAt)}` : ""}{o.completedAt ? ` · done ${fmtDate(o.completedAt)}` : ""}
                    </div>
                    {ex && (ex.entryCount > 0 || o.status === "IN_PROGRESS") && (
                      <div className="text-xs text-slate-500">
                        In {fmtQty(ex.qtyIn)} · good <span className="font-medium text-emerald-700">{fmtQty(ex.qtyGood)}</span>
                        {ex.qtyRejected > 0 && <> · rejected <span className="font-medium text-rose-700">{fmtQty(ex.qtyRejected)}</span></>}
                        {ex.qtyRework > 0 && <> · rework <span className="font-medium text-amber-700">{fmtQty(ex.qtyRework)}</span></>}
                        {ex.actualHours ? ` · ${fmtQty(ex.actualHours)}h worked` : ""}
                      </div>
                    )}
                    {ex?.locked && (o.status === "NOT_STARTED" || o.status === "IN_PROGRESS") && openCard && (
                      <p className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-amber-700">
                        <Lock className="h-3 w-3" aria-hidden /> {blockerMessage(ex.blockers)}
                      </p>
                    )}
                    {ex?.overrideReason && <p className="mt-0.5 text-[11px] text-slate-500">Sequence override: {ex.overrideReason}</p>}
                  </div>
                  <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                    <Badge status={ex?.displayStatus ?? o.status} />
                    {canFlowWrite && openCard && (
                      <OperationStatusActions
                        jobcardId={j.id}
                        opId={o.id}
                        opRef={ex?.ref ?? String(o.sequence)}
                        status={o.status}
                        showStart={!releaseGate && taskCount === 0}
                        showProgressActions={taskCount === 0}
                        canSkip={isManagerRole}
                        locked={Boolean(ex?.locked)}
                        canOverride={isManagerRole}
                        canUndo={taskCount === 0}
                        undoNeedsReason={(ex?.entryCount ?? 0) > 0}
                        canReopen={isManagerRole && taskCount === 0}
                      />
                    )}
                  </div>
                </div>
                {o.instructions && <p className="text-xs text-slate-500">{o.instructions}</p>}
                {!!tasks.length && <OperationTasksPanel tasks={tasks} viewerId={user.id} canReview={canReview} logOutput={false} />}
                {showEntries && <OperationEntryPanel operationId={o.id} entryCount={ex?.entryCount ?? 0} canBook={canBook} />}
                {canAssign && openCard && <OperationAssignForm jobcardId={j.id} operationId={o.id} users={users} departments={departments} fixedDepartmentId={user.role === "DEPARTMENT_HEAD" ? viewerDepartmentId : null} />}
              </div>
            );
          })}
        </div>
      </div>

      {canAddTasks && (
        <AddOperationForm jobcardId={j.id} processes={processes} departments={departments}
          people={users.map((u) => ({ id: u.id, name: u.name, role: u.role, departmentId: u.departmentId }))}
          fixedDepartmentId={user.role === "DEPARTMENT_HEAD" ? viewerDepartmentId : null} />
      )}

      <div className="grid gap-5 xl:grid-cols-2">
        <ActivityTimeline items={activity} />
        <NotesPanel jobcardId={j.id} notes={j.notes} />
      </div>

      {/* Field-level audit trail; collapsed (loads on open) since Activity above already lists the events. */}
      <AuditHistory entity="Jobcard" id={j.id} title="Audit trail" defaultOpen={false} />
    </div>
  );
}
