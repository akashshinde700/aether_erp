import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { notFound } from "next/navigation";
import { PageHeader, Badge, LinkButton } from "@/components/ui";
import { DetailGrid } from "@/components/DocDetail";
import { DocActions } from "@/components/DocActions";
import { fmtDate, fmtQty } from "@/lib/format";
import { effectiveChecklist, computeProgress } from "@/lib/checklist";
import { AttachmentPanel, Att } from "@/components/AttachmentPanel";
import { ChecklistPanel } from "@/components/ChecklistPanel";
import { NotesPanel } from "@/components/NotesPanel";
import { JobcardAssignPanel } from "@/components/JobcardAssignPanel";
import { AssignmentItem } from "@/components/AssignmentItem";

export const dynamic = "force-dynamic";

export default async function JobcardDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getSessionUser();
  const j = await prisma.jobcard.findUnique({
    where: { id: Number(id) },
    include: {
      party: true, item: true,
      operations: { orderBy: { sequence: "asc" } },
      batches: true,
      assignedOperator: { select: { id: true, name: true } },
      projectEngineer: { select: { id: true, name: true } },
      notes: { orderBy: { createdAt: "desc" }, include: { author: { select: { id: true, name: true } } } },
    },
  });
  if (!j) notFound();

  // Enforce the same row scope in the server-rendered page as the JSON API:
  // direct navigation must not reveal another operator's or engineer's project.
  const myAssignmentsOnCard = await prisma.assignment.count({
    where: { assignedToId: user?.id ?? -1, attachment: { refType: "JOBCARD", refId: j.id } },
  });
  if (user?.role === "OPERATOR" && j.assignedOperatorId !== user.id && myAssignmentsOnCard === 0) notFound();
  if (user?.role === "PROJECT_ENGINEER" && j.projectEngineerId !== user.id && j.assignedOperatorId !== user.id && myAssignmentsOnCard === 0) notFound();
  let viewerDepartmentId: number | null = null;
  if (user?.role === "DEPARTMENT_HEAD") {
    const member = await prisma.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
    viewerDepartmentId = member?.departmentId ?? null;
    if (!viewerDepartmentId) notFound();
    const departmentWork = await prisma.assignment.count({
      where: { departmentId: viewerDepartmentId, attachment: { refType: "JOBCARD", refId: j.id } },
    });
    if (!departmentWork) notFound();
  }

  const [attachments, users] = await Promise.all([
    prisma.attachment.findMany({
      where: { refType: "JOBCARD", refId: j.id, ...(viewerDepartmentId ? { assignments: { some: { departmentId: viewerDepartmentId } } } : {}) },
      orderBy: { createdAt: "desc" },
      include: {
        assignments: {
          where: viewerDepartmentId ? { departmentId: viewerDepartmentId } : undefined,
          include: {
            assignedTo: { select: { id: true, name: true, role: true } },
            assignedBy: { select: { id: true, name: true } },
            department: { select: { id: true, name: true } },
          },
        },
      },
    }),
    prisma.user.findMany({
      where: { isActive: true, ...(viewerDepartmentId ? { departmentId: viewerDepartmentId } : {}) },
      select: { id: true, name: true, role: true, department: { select: { id: true, name: true } } },
      orderBy: { name: "asc" },
    }),
  ]);

  const assignmentInclude = { attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } }, department: true, assignedBy: { select: { id: true, name: true } }, assignedTo: { select: { id: true, name: true, role: true } } };
  const cardAssignments = await prisma.assignment.findMany({
    where: { attachment: { refType: "JOBCARD", refId: j.id }, ...(viewerDepartmentId ? { departmentId: viewerDepartmentId } : {}) },
    orderBy: { createdAt: "desc" },
    include: assignmentInclude as any,
  });

  const checklist = effectiveChecklist(j.checklist);
  const progress = computeProgress({ ...j, operations: j.operations as any });
  const canAssignCard = !!user && ["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role);
  const operators = users.filter((u) => u.role === "OPERATOR" || u.role === "STAFF");
  const engineers = users.filter((u) => u.role === "PROJECT_ENGINEER");

  const atts: Att[] = attachments.map((a: any) => ({
    ...a,
    assignments: a.assignments.map((x: any) => ({ ...x })),
  }));

  return (
    <div className="space-y-5">
      <PageHeader title={`Jobcard ${j.number}`} subtitle={`${j.itemDescription} · ${j.party?.name ?? "internal"}`}
        actions={<div className="flex flex-wrap items-center gap-2">
          <LinkButton href={`/jobcards/${j.id}/print`} label="🖨 Print" variant="secondary" />
          <DocActions backHref="/jobcards" actions={[
          { label: "Start jobcard", endpoint: `/api/jobcards/${j.id}/status`, hidden: j.status !== "DRAFT", variant: "primary" },
          { label: "Complete project", endpoint: `/api/jobcards/${j.id}/complete`,
            hidden: j.status === "COMPLETED" || j.status === "CANCELLED", variant: "success",
            confirm: "Mark this project completed? Requires recorded production and all drawing assignments closed." },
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
          { label: "Item", value: j.item ? `${j.item.code} · ${j.item.name}` : "-" },
          { label: "Qty ordered", value: fmtQty(Number(j.qtyOrdered)) },
          { label: "Qty produced", value: <span className="font-bold text-indigo-700">{fmtQty(Number(j.qtyProduced))}</span> },
          { label: "Qty rejected", value: fmtQty(Number(j.qtyRejected)) },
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
            canUpload={j.status !== "COMPLETED" && ["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user?.role ?? "")} />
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
          {cardAssignments.map((a: any) => (
            <AssignmentItem key={a.id} a={a} viewerId={user?.id ?? 0} />
          ))}
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Operations — task progress</div>
        <div className="divide-y divide-slate-50">
          {j.operations.length === 0 && <p className="px-4 py-6 text-sm text-slate-400">No operations on this jobcard.</p>}
          {j.operations.map((o) => (
            <div key={o.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-xs font-bold text-slate-600">{o.sequence}</span>
              <div className="min-w-40">
                <div className="text-sm font-medium text-slate-800">{o.processName}</div>
                <div className="text-xs text-slate-400">
                  {o.machineName ?? "any machine"} · {o.assignedTo ?? "unassigned"} · est {o.estimatedHours ? `${o.estimatedHours}h` : "-"}
                  {o.startedAt ? ` · started ${fmtDate(o.startedAt)}` : ""}{o.completedAt ? ` · done ${fmtDate(o.completedAt)}` : ""}
                </div>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <Badge status={o.status} />
                {o.status === "NOT_STARTED" && (
                  <OpActions opId={o.id} jobcardId={j.id} can={["IN_PROGRESS"]} />
                )}
                {o.status === "IN_PROGRESS" && (
                  <OpActions opId={o.id} jobcardId={j.id} can={["COMPLETED", "SKIPPED"]} />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <NotesPanel jobcardId={j.id} notes={j.notes.map((n: any) => ({ ...n }))} />
    </div>
  );
}

function OpActions({ opId, jobcardId, can }: { opId: number; jobcardId: number; can: string[] }) {
  const labels: Record<string, string> = { IN_PROGRESS: "Start", COMPLETED: "Complete", SKIPPED: "Skip", NOT_STARTED: "Start" };
  return (
    <DocActions actions={can.map((st) => ({
      label: labels[st] ?? st,
      endpoint: `/api/jobcards/${jobcardId}/operations/${opId}/status`,
      variant: st === "COMPLETED" ? "success" : st === "SKIPPED" ? "danger" : "secondary",
      confirm: st === "COMPLETED" ? `Mark operation ${opId} complete?` : undefined,
    }))} />
  );
}
