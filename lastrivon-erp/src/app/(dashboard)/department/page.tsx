import Link from "next/link";
import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { AssignmentItem, type AssignmentOutput } from "@/components/AssignmentItem";
import { openableJobcardIds, requirePageAccess } from "@/lib/scoping";
import { posInt } from "@/lib/api";
import { Users, GitBranch, AlertTriangle, Inbox, CheckCircle2, ClipboardCheck, type LucideIcon } from "lucide-react";
import { ASSIGNMENT_INCLUDE } from "@/server/api/assignments";
import { OPERATION_TASK_INCLUDE } from "@/server/api/operationTasks";
import { OperationTasksPanel } from "@/components/OperationTasksPanel";
import { DepartmentDelegation } from "@/components/DepartmentDelegation";
import { pagesFromJson } from "@/components/pdf/pageRanges";

export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

/** Department board — pending approvals first, incoming work to delegate, team load, overdue work and projects. */
export default async function DepartmentPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await requirePageAccess("department");
  const uid = user.id;
  const sp = await searchParams;
  const isManager = user.role === "ADMIN" || user.role === "MANAGER";

  const me = await prisma.user.findUnique({ where: { id: uid }, select: { departmentId: true } });
  // Managers may look at any department (?dept=); everyone else sees their own.
  const requestedDept = isManager ? posInt(Array.isArray(sp.dept) ? sp.dept[0] : sp.dept) : null;
  const deptId = requestedDept ?? me?.departmentId ?? null;
  const [dept, allDepartments] = await Promise.all([
    deptId ? prisma.department.findUnique({ where: { id: deptId }, include: { headUser: { select: { id: true, name: true } } } }) : Promise.resolve(null),
    isManager ? prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : Promise.resolve([]),
  ]);

  if (!dept) {
    return (
      <div className="space-y-5">
        <PageHeader title="Department" subtitle="Department workload & delegation" />
        <div className="rounded-xl bg-white px-4 py-10 text-center shadow-sm ring-1 ring-slate-200">
          {isManager && allDepartments.length ? (
            <div className="space-y-3">
              <p className="text-sm text-slate-500">Choose a department board to open:</p>
              <div className="flex flex-wrap justify-center gap-2">
                {allDepartments.map((d) => <Link key={d.id} href={`/department?dept=${d.id}`} className="rounded-md bg-indigo-50 px-3 py-1.5 text-sm font-medium text-indigo-700 hover:bg-indigo-100">{d.name}</Link>)}
              </div>
            </div>
          ) : (
            <p className="text-sm text-slate-500">Your account is not linked to a department yet. An Admin can set it from the Departments master.</p>
          )}
        </div>
      </div>
    );
  }

  const [members, deptAssignments, deptTasks] = await Promise.all([
    prisma.user.findMany({
      where: { departmentId: dept.id, isActive: true, role: { in: ["OPERATOR", "STAFF"] } },
      orderBy: { name: "asc" },
      select: { id: true, name: true, role: true },
    }),
    prisma.assignment.findMany({ where: { departmentId: dept.id }, orderBy: { createdAt: "desc" }, take: 400, include: ASSIGNMENT_INCLUDE }),
    prisma.jobcardOperationAssignee.findMany({
      where: { operation: { departmentId: dept.id } },
      orderBy: { createdAt: "desc" },
      take: 400,
      include: OPERATION_TASK_INCLUDE,
    }),
  ]);

  const outputs = deptAssignments.length
    ? await prisma.attachment.findMany({ where: { refType: "ASSIGNMENT", refId: { in: deptAssignments.map((a) => a.id) } }, select: { id: true, filename: true, refId: true } })
    : [];
  const outputsBy = new Map<number, AssignmentOutput[]>();
  for (const file of outputs) outputsBy.set(file.refId, [...(outputsBy.get(file.refId) ?? []), { id: file.id, filename: file.filename }]);
  const withOutputs = <T extends { id: number }>(a: T) => ({ ...a, outputs: outputsBy.get(a.id) ?? [] });

  const deptCardIds = [...new Set(deptAssignments.filter((a) => a.attachment?.refType === "JOBCARD").map((a) => a.attachment.refId))];
  const deptCards = await prisma.jobcard.findMany({
    where: { id: { in: deptCardIds.length ? deptCardIds : [-1] } },
    orderBy: { id: "desc" },
    include: { party: { select: { name: true } } },
    take: 12,
  });
  // Link only the jobcards this viewer can open: a Department Head opens cards with a live drawing
  // assignment in the department, not every card that has an operation routed here.
  const openJobcards = await openableJobcardIds(user, [...deptCardIds, ...deptTasks.map((t) => t.operation.jobcardId)]);
  const openable = new Set(openJobcards);
  const opensJobcard = (a: (typeof deptAssignments)[number]) => a.attachment?.refType === "JOBCARD" && openable.has(a.attachment.refId);

  const now = new Date();
  const isOpen = (status: string) => !["COMPLETED", "CANCELLED"].includes(status);
  const live = deptAssignments.filter((a) => a.status !== "CANCELLED");
  const open = live.filter((a) => isOpen(a.status));
  const overdue = live.filter((a) => a.dueDate && a.dueDate < now && isOpen(a.status));
  const completed = live.filter((a) => a.status === "COMPLETED");

  // Pending approvals: operator submissions waiting for this reviewer (drawings first, then operation tasks).
  const drawingApprovals = live.filter((a) => a.status === "SUBMITTED" && (a.assignedById === uid || (isManager && a.parentAssignmentId !== null)));
  const taskApprovals = deptTasks.filter((t) => t.status === "SUBMITTED");
  const incoming = live.filter((a) => a.assignedToId === uid && a.parentAssignmentId === null);
  const children = new Map<number, typeof live>();
  for (const a of live) if (a.parentAssignmentId) children.set(a.parentAssignmentId, [...(children.get(a.parentAssignmentId) ?? []), a]);

  // Team load per member: drawings + operation tasks.
  const load = members.map((member) => {
    const drawings = live.filter((a) => a.assignedToId === member.id);
    const tasks = deptTasks.filter((t) => t.userId === member.id && t.status !== "CANCELLED");
    return {
      ...member,
      open: drawings.filter((a) => isOpen(a.status)).length + tasks.filter((t) => isOpen(t.status)).length,
      inProgress: drawings.filter((a) => a.status === "IN_PROGRESS").length + tasks.filter((t) => t.status === "IN_PROGRESS").length,
      submitted: drawings.filter((a) => a.status === "SUBMITTED").length + tasks.filter((t) => t.status === "SUBMITTED").length,
      overdue: drawings.filter((a) => a.dueDate && a.dueDate < now && isOpen(a.status)).length,
      done: drawings.filter((a) => a.status === "COMPLETED").length + tasks.filter((t) => t.status === "COMPLETED").length,
    };
  });
  const maxOpen = Math.max(1, ...load.map((m) => m.open));

  return (
    <div className="space-y-5">
      <PageHeader title={dept.name} subtitle={`Head: ${dept.headUser?.name ?? "—"} · ${members.length} operators on the floor`}
        actions={isManager && allDepartments.length > 1 ? (
          <div className="flex flex-wrap gap-1">
            {allDepartments.map((d) => (
              <Link key={d.id} href={`/department?dept=${d.id}`} className={`rounded-md px-2.5 py-1 text-xs font-medium ${d.id === dept.id ? "bg-indigo-600 text-white" : "bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50"}`}>{d.name}</Link>
            ))}
          </div>
        ) : undefined} />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <Stat icon={Users} label="Members" value={members.length} />
        <Stat icon={ClipboardCheck} label="Waiting for approval" value={drawingApprovals.length + taskApprovals.length} tone="violet" />
        <Stat icon={GitBranch} label="Drawings in department" value={live.length} />
        <Stat icon={Inbox} label="Still open" value={open.length} tone="amber" />
        <Stat icon={AlertTriangle} label="Overdue" value={overdue.length} tone="red" />
        <Stat icon={CheckCircle2} label="Completed" value={completed.length} tone="emerald" />
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-violet-200">
        <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
          <ClipboardCheck className="h-4 w-4 text-violet-600" />
          <span className="text-sm font-semibold text-slate-800">Pending approvals</span>
          <span className="rounded-full bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-700">{drawingApprovals.length + taskApprovals.length}</span>
          <span className="text-[11px] text-slate-400">Approve, or send back with a rework reason.</span>
        </div>
        {drawingApprovals.length + taskApprovals.length === 0 ? (
          <p className="px-4 py-5 text-sm text-slate-400">Nothing is waiting for your review.</p>
        ) : (
          <>
            <div className="divide-y divide-slate-50">
              {drawingApprovals.map((a) => <AssignmentItem key={a.id} a={withOutputs(a)} viewerId={uid} showFile linkToJobcard canOpenJobcard={opensJobcard(a)} />)}
            </div>
            {taskApprovals.length > 0 && (
              <div className="border-t border-slate-100">
                <OperationTasksPanel tasks={taskApprovals} viewerId={uid} canReview={user.role === "DEPARTMENT_HEAD"} showJobcard openJobcardIds={openJobcards} />
              </div>
            )}
          </>
        )}
      </div>

      {user.role === "DEPARTMENT_HEAD" && (
        <DepartmentDelegation parents={incoming.map((a) => {
          const kids = children.get(a.id) ?? [];
          const whole = kids.some((child) => !child.pageNumbers);
          return {
            id: a.id,
            status: a.status,
            pageNumbers: a.pageNumbers,
            attachment: a.attachment ? { id: a.attachment.id, filename: a.attachment.filename, refId: a.attachment.refId, pageCount: a.attachment.pageCount } : null,
            from: a.assignedBy?.name ?? null,
            dueDate: a.dueDate,
            delegatedPages: whole ? null : [...new Set(kids.flatMap((child) => pagesFromJson(child.pageNumbers) ?? []))],
            children: kids.length,
          };
        })} />
      )}

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          {overdue.length > 0 && (
            <div className="rounded-xl bg-white shadow-sm ring-1 ring-red-200">
              <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
                <AlertTriangle className="h-4 w-4 text-red-500" />
                <span className="text-sm font-semibold text-slate-800">Overdue</span>
                <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700">{overdue.length}</span>
              </div>
              <ul className="divide-y divide-slate-50">
                {overdue.slice(0, 12).map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center gap-2 px-4 py-2 text-xs">
                    {opensJobcard(a)
                      ? <Link href={`/jobcards/${a.attachment.refId}`} className="font-medium text-indigo-700 hover:underline">{a.attachment.filename}</Link>
                      : <span className="font-medium text-slate-700">{a.attachment.filename}</span>}
                    <span className="text-slate-500">{a.assignedTo?.name}</span>
                    <Badge status={a.status} />
                    <span className="ml-auto text-red-700">due {a.dueDate?.toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">
              Department drawings — delegate &amp; track ({completed.length} completed)
            </div>
            <div className="divide-y divide-slate-50">
              {deptAssignments.length === 0 && (
                <p className="px-4 py-6 text-sm text-slate-400">
                  Nothing assigned to this department yet. When a Project Engineer hands over drawing pages they appear under Incoming work.
                </p>
              )}
              {deptAssignments.filter((a) => !drawingApprovals.includes(a)).map((a) => (
                <AssignmentItem key={a.id} a={withOutputs(a)} viewerId={uid} showFile linkToJobcard canOpenJobcard={opensJobcard(a)} />
              ))}
            </div>
          </div>

          <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">Operation tasks — operator submission and department review</div>
            <OperationTasksPanel tasks={deptTasks.filter((t) => t.status !== "SUBMITTED")} viewerId={uid} canReview={user.role === "DEPARTMENT_HEAD"} showJobcard openJobcardIds={openJobcards} />
          </div>
        </div>

        <div className="space-y-5">
          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="mb-3 text-sm font-semibold text-slate-800">Team load</div>
            {load.length === 0 ? <p className="text-xs text-slate-400">No operators in this department yet.</p> : (
              <div className="space-y-3">
                {load.map((m) => (
                  <div key={m.id} className="text-xs">
                    <div className="flex items-center gap-2">
                      <span className="w-32 truncate font-medium text-slate-700">{m.name}</span>
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                        <div className={`h-full rounded-full ${m.overdue ? "bg-red-500" : "bg-amber-500"}`} style={{ width: `${Math.round((m.open / maxOpen) * 100)}%` }} />
                      </div>
                      <span className="w-14 text-right tabular-nums text-slate-500">{m.open} open</span>
                    </div>
                    <div className="mt-0.5 pl-[8.5rem] text-[10px] text-slate-400">
                      {m.inProgress} in progress · {m.submitted} submitted · {m.done} done{m.overdue ? ` · ${m.overdue} overdue` : ""}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <div className="mb-3 text-sm font-semibold text-slate-800">Projects on the floor</div>
            <div className="space-y-2">
              {deptCards.length === 0 && <p className="text-xs text-slate-400">No jobcards with this department&apos;s drawings yet.</p>}
              {deptCards.slice(0, 8).map((jc) => {
                const row = (
                  <>
                    <span className={`font-medium ${openable.has(jc.id) ? "text-indigo-700" : "text-slate-700"}`}>{jc.number}</span>
                    <span className="truncate text-slate-500">{jc.itemDescription}</span>
                    <Badge status={jc.status} />
                  </>
                );
                return openable.has(jc.id)
                  ? <Link key={jc.id} href={`/jobcards/${jc.id}`} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-slate-50">{row}</Link>
                  : <div key={jc.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs">{row}</div>;
              })}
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
    red: "bg-red-50 text-red-700",
    violet: "bg-violet-50 text-violet-700",
    emerald: "bg-emerald-50 text-emerald-700",
  };
  return (
    <div className="flex items-center gap-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${tones[tone]}`}><Icon className="h-5 w-5" /></div>
      <div className="min-w-0">
        <div className="text-xl font-bold tabular-nums text-slate-900">{value}</div>
        <div className="truncate text-[11px] text-slate-500">{label}</div>
      </div>
    </div>
  );
}
