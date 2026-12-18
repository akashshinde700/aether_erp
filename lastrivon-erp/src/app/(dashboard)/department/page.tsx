import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { AssignmentItem } from "@/components/AssignmentItem";
import { requirePageAccess } from "@/lib/scoping";
import Link from "next/link";
import { Users, GitBranch, AlertTriangle, Inbox, type LucideIcon } from "lucide-react";
import { ASSIGNMENT_INCLUDE } from "@/server/api/assignments";
import { OPERATION_TASK_INCLUDE } from "@/server/api/operationTasks";
import { OperationTasksPanel } from "@/components/OperationTasksPanel";
import { DepartmentDelegation } from "@/components/DepartmentDelegation";

export const dynamic = "force-dynamic";

/** Department Head workspace — the department's delegated drawings, each
 *  operator's workload, and the hand-down controls. */
export default async function DepartmentPage() {
  const user = await requirePageAccess("department");
  const uid = user.id;

  const me = await prisma.user.findUnique({
    where: { id: uid },
    select: { department: { include: { headUser: { select: { id: true, name: true } } } } },
  });
  const dept = me?.department;

  const [members, deptAssignments, deptTasks] = await Promise.all([
    prisma.user.findMany({
      where: { departmentId: dept?.id ?? -1, isActive: true, role: { in: ["OPERATOR", "STAFF"] } },
      orderBy: { name: "asc" },
      select: { id: true, name: true, role: true },
    }),
    prisma.assignment.findMany({
      where: { departmentId: dept?.id ?? -1 },
      orderBy: { createdAt: "desc" },
      include: ASSIGNMENT_INCLUDE,
    }),
    prisma.jobcardOperationAssignee.findMany({
      where: { operation: { departmentId: dept?.id ?? -1 } },
      orderBy: { createdAt: "desc" },
      include: OPERATION_TASK_INCLUDE,
    }),
  ]);

  // jobcards linked to this department's drawing assignments (matches API/detail scope)
  const deptCardIds = [...new Set(
    deptAssignments
      .filter((a) => a.attachment?.refType === "JOBCARD")
      .map((a) => a.attachment.refId),
  )];
  const deptCards = await prisma.jobcard.findMany({
    where: deptCardIds.length ? { id: { in: deptCardIds } } : { id: -1 },
    orderBy: { id: "desc" },
    include: { party: { select: { name: true } }, assignedOperator: { select: { id: true, name: true } } },
    take: 12,
  });

  const open = deptAssignments.filter((a) => !["COMPLETED", "CANCELLED"].includes(a.status));
  const now = new Date();
  const overdue = deptAssignments.filter((a) => a.dueDate && a.dueDate < now && !["COMPLETED", "CANCELLED"].includes(a.status));
  const completed = deptAssignments.filter((a) => a.status === "COMPLETED");

  // per-operator workload from the assignment table
  const byOperator: Record<string, { open: number; done: number }> = {};
  for (const a of deptAssignments) {
    const key = a.assignedTo?.name ?? "—";
    byOperator[key] ??= { open: 0, done: 0 };
    if (["COMPLETED"].includes(a.status)) byOperator[key].done++;
    else if (!["CANCELLED"].includes(a.status)) byOperator[key].open++;
  }

  if (!dept) {
    return (
      <div className="space-y-5">
        <PageHeader title="Department" subtitle="Department workload & delegation" />
        <div className="rounded-xl bg-white px-4 py-10 text-center shadow-sm ring-1 ring-slate-200">
          <p className="text-sm text-slate-500">
            Your account is not linked to a department yet. An Admin can set it from the Departments master.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <PageHeader title={dept.name} subtitle={`Head: ${dept.headUser?.name ?? "—"} · ${members.length} operators/employees on the floor`} />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat icon={Users} label="Department members" value={members.length} />
        <Stat icon={GitBranch} label="Drawings delegated" value={deptAssignments.length} />
        <Stat icon={Inbox} label="Still open" value={open.length} tone="amber" />
        <Stat icon={AlertTriangle} label="Overdue" value={overdue.length} tone="rose" />
      </div>

      {user.role === "DEPARTMENT_HEAD" && (
        <DepartmentDelegation
          parents={deptAssignments.filter((assignment) => assignment.assignedToId === uid && !assignment.parentAssignmentId).map((assignment) => ({
            id: assignment.id,
            status: assignment.status,
            pageNumbers: assignment.pageNumbers,
            attachment: assignment.attachment ? { filename: assignment.attachment.filename, refId: assignment.attachment.refId } : null,
          }))}
          members={members}
        />
      )}

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Operation tasks — operator submission and department review</div>
        <OperationTasksPanel tasks={deptTasks} viewerId={uid} canReview={user.role === "DEPARTMENT_HEAD"} showJobcard />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200 lg:col-span-2">
          <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
            Department drawings — delegate & track ({completed.length} completed)
          </div>
          <div className="divide-y divide-slate-50">
            {deptAssignments.length === 0 && (
              <p className="px-4 py-6 text-sm text-slate-400">
                Nothing delegated to this department yet. Open a project, upload drawings, and hand pages to your operators from the project page.
              </p>
            )}
            {deptAssignments.map((a) => (
              <AssignmentItem key={a.id} a={a} viewerId={uid} showFile
                linkToJobcard />
            ))}
          </div>
        </div>

        <div className="space-y-5">
          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="mb-3 text-sm font-semibold text-slate-800">Operator workload</div>
            <div className="space-y-2.5">
              {Object.entries(byOperator).length === 0 && <p className="text-xs text-slate-400">No delegated work recorded yet.</p>}
              {(() => {
                const entries = Object.entries(byOperator);
                const maxOpen = Math.max(...entries.map(([, w]) => w.open), 1);
                return entries.map(([name, w]) => (
                  <div key={name} className="flex items-center gap-3 text-xs">
                    <span className="w-32 truncate text-slate-600">{name}</span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                      <div className="h-full rounded-full bg-amber-500" style={{ width: `${Math.round((w.open / maxOpen) * 100)}%` }} />
                    </div>
                    <span className="tabular-nums text-slate-400">{w.open} open / {w.done} done</span>
                  </div>
                ));
              })()}
            </div>
          </div>

          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="mb-3 text-sm font-semibold text-slate-800">Projects on the floor</div>
            <div className="space-y-2">
              {deptCards.length === 0 && <p className="text-xs text-slate-400">No jobcards assigned to department members yet.</p>}
              {deptCards.slice(0, 6).map((jc) => (
                <Link key={jc.id} href={`/jobcards/${jc.id}`} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-slate-50">
                  <span className="font-medium text-indigo-700">{jc.number}</span>
                  <span className="truncate text-slate-500">{jc.itemDescription}</span>
                  <Badge status={jc.status} />
                </Link>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Stat({ icon: Icon, label, value, tone = "indigo" }: { icon: LucideIcon; label: string; value: number; tone?: string }) {
  const tones: Record<string, string> = {
    indigo: "bg-indigo-50 text-indigo-700",
    amber: "bg-amber-50 text-amber-700",
    rose: "bg-rose-50 text-rose-700",
    emerald: "bg-emerald-50 text-emerald-700",
  };
  return (
    <div className="flex items-center gap-4 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <div className={`flex h-11 w-11 items-center justify-center rounded-lg ${tones[tone]}`}>
        <Icon className="h-5 w-5" />
      </div>
      <div>
        <div className="text-2xl font-bold tabular-nums text-slate-900">{value}</div>
        <div className="text-xs text-slate-500">{label}</div>
      </div>
    </div>
  );
}
