import Link from "next/link";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { computeProgress } from "@/lib/checklist";
import { AssignmentItem, type AssignmentOutput } from "@/components/AssignmentItem";
import { openableJobcardIds, requirePageAccess } from "@/lib/scoping";
import { ClipboardList, Hourglass, PlayCircle, Send, CheckCircle2, RotateCcw, AlarmClock, Percent, Search, type LucideIcon } from "lucide-react";
import { ASSIGNMENT_INCLUDE } from "@/server/api/assignments";
import { OPERATION_TASK_INCLUDE } from "@/server/api/operationTasks";
import { OperationTasksPanel } from "@/components/OperationTasksPanel";

export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;
type Tab = "mine" | "given" | "all";

const STATUS_FILTERS = [
  { value: "open", label: "Open" },
  { value: "ASSIGNED", label: "Pending" },
  { value: "IN_PROGRESS", label: "In progress" },
  { value: "SUBMITTED", label: "Submitted" },
  { value: "REOPENED", label: "Reopened" },
  { value: "overdue", label: "Overdue" },
  { value: "COMPLETED", label: "Completed" },
  { value: "any", label: "All statuses" },
];

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

export default async function MyWorkPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await requirePageAccess("my-work");
  const uid = user.id;
  const sp = await searchParams;
  const isManager = user.role === "ADMIN" || user.role === "MANAGER";
  const canDelegate = isManager || user.role === "PROJECT_ENGINEER" || user.role === "DEPARTMENT_HEAD";
  const requested = one(sp.tab) as Tab;
  const tab: Tab = requested === "given" && canDelegate ? "given" : requested === "all" && isManager ? "all" : "mine";
  const status = STATUS_FILTERS.some((f) => f.value === one(sp.status)) ? one(sp.status) : "open";
  const priority = ["LOW", "MEDIUM", "HIGH", "URGENT"].includes(one(sp.priority)) ? one(sp.priority) : "";
  const q = one(sp.q).trim().slice(0, 80);

  const where: Prisma.AssignmentWhereInput = tab === "mine" ? { assignedToId: uid } : tab === "given" ? { assignedById: uid } : {};
  const [rows, myTasks] = await Promise.all([
    prisma.assignment.findMany({ where, orderBy: { createdAt: "desc" }, take: 500, include: ASSIGNMENT_INCLUDE }),
    tab === "mine"
      ? prisma.jobcardOperationAssignee.findMany({ where: { userId: uid }, orderBy: { createdAt: "desc" }, include: OPERATION_TASK_INCLUDE })
      : Promise.resolve([]),
  ]);

  const cardIds = [...new Set(rows.filter((a) => a.attachment?.refType === "JOBCARD").map((a) => a.attachment.refId))];
  const cards = new Map((await prisma.jobcard.findMany({
    where: { id: { in: cardIds.length ? cardIds : [-1] } },
    select: { id: true, number: true, itemDescription: true, party: { select: { name: true } } },
  })).map((card) => [card.id, card]));

  const now = new Date();
  const isOpen = (s: string) => !["COMPLETED", "CANCELLED"].includes(s);
  const isOverdue = (a: { dueDate: Date | null; status: string }) => Boolean(a.dueDate && isOpen(a.status) && a.dueDate < now);
  const live = rows.filter((a) => a.status !== "CANCELLED");
  const count = (s: string) => live.filter((a) => a.status === s).length;
  const completed = count("COMPLETED");
  const stats = {
    total: live.length,
    pending: count("ASSIGNED"),
    inProgress: count("IN_PROGRESS"),
    submitted: count("SUBMITTED"),
    completed,
    reopened: count("REOPENED"),
    overdue: live.filter(isOverdue).length,
    pct: live.length ? Math.round((completed / live.length) * 100) : 0,
  };

  const needle = q.toLowerCase();
  const visible = rows.filter((a) => {
    if (status === "open" ? !isOpen(a.status) : status === "overdue" ? !isOverdue(a) : status === "any" ? false : a.status !== status) return false;
    if (priority && a.priority !== priority) return false;
    if (!needle) return true;
    const card = cards.get(a.attachment.refId);
    return [a.attachment.filename, a.instructions, a.assignedTo?.name, a.assignedBy?.name, a.department?.name, card?.number, card?.itemDescription, card?.party?.name]
      .some((text) => text?.toLowerCase().includes(needle));
  });

  const outputs = visible.length
    ? await prisma.attachment.findMany({ where: { refType: "ASSIGNMENT", refId: { in: visible.map((a) => a.id) } }, select: { id: true, filename: true, refId: true } })
    : [];
  const outputsBy = new Map<number, AssignmentOutput[]>();
  for (const file of outputs) outputsBy.set(file.refId, [...(outputsBy.get(file.refId) ?? []), { id: file.id, filename: file.filename }]);

  // Projects reachable through drawing or operation-task assignments (operator view).
  const myCards = tab === "mine"
    ? await prisma.jobcard.findMany({
        where: {
          OR: [
            { assignedOperatorId: uid },
            { id: { in: [...new Set([...cardIds, ...myTasks.map((task) => task.operation.jobcardId)])].concat(-1) } },
          ],
        },
        orderBy: { id: "desc" },
        take: 30,
        include: { party: { select: { name: true } }, operations: { select: { status: true } } },
      })
    : [];
  // Link only the jobcards this viewer can open (the rule /jobcards/<id> applies): an operation task, or a
  // drawing handed out on someone else's card, does not by itself open that card.
  const openJobcards = await openableJobcardIds(user, [...cardIds, ...myTasks.map((task) => task.operation.jobcardId), ...myCards.map((jc) => jc.id)]);
  const openable = new Set(openJobcards);
  const opensJobcard = (a: (typeof rows)[number]) => a.attachment?.refType === "JOBCARD" && openable.has(a.attachment.refId);

  const href = (patch: Record<string, string>) => {
    const params = new URLSearchParams({ tab, status, ...(priority ? { priority } : {}), ...(q ? { q } : {}), ...patch });
    for (const [key, value] of [...params.entries()]) if (!value) params.delete(key);
    return `/my-work?${params.toString()}`;
  };
  const tabs: { key: Tab; label: string; show: boolean }[] = [
    { key: "mine", label: "Assigned to me", show: true },
    { key: "given", label: "Assigned by me", show: canDelegate },
    { key: "all", label: "All", show: isManager },
  ];
  const openTasks = myTasks.filter((task) => isOpen(task.status));

  return (
    <div className="space-y-5">
      <PageHeader title="My Work" subtitle={`Drawings, pages and operation tasks for ${user.name}`} />

      <nav className="flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1" aria-label="Work views">
        {tabs.filter((t) => t.show).map((t) => (
          <Link key={t.key} href={href({ tab: t.key })} aria-current={tab === t.key ? "page" : undefined}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${tab === t.key ? "bg-white text-indigo-700 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}>
            {t.label}
          </Link>
        ))}
      </nav>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-8">
        <StatCard icon={ClipboardList} label="Total" value={stats.total} tone="slate" href={href({ status: "any" })} />
        <StatCard icon={Hourglass} label="Pending" value={stats.pending} tone="amber" href={href({ status: "ASSIGNED" })} />
        <StatCard icon={PlayCircle} label="In progress" value={stats.inProgress} tone="indigo" href={href({ status: "IN_PROGRESS" })} />
        <StatCard icon={Send} label="Submitted" value={stats.submitted} tone="violet" href={href({ status: "SUBMITTED" })} />
        <StatCard icon={CheckCircle2} label="Completed" value={stats.completed} tone="emerald" href={href({ status: "COMPLETED" })} />
        <StatCard icon={RotateCcw} label="Reopened" value={stats.reopened} tone="orange" href={href({ status: "REOPENED" })} />
        <StatCard icon={AlarmClock} label="Overdue" value={stats.overdue} tone="red" href={href({ status: "overdue" })} />
        <StatCard icon={Percent} label="Completion" value={`${stats.pct}%`} tone="emerald" />
      </div>

      <form method="get" className="flex flex-wrap items-end gap-2 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
        <input type="hidden" name="tab" value={tab} />
        <label className="min-w-56 flex-1">
          <span className="mb-1 block text-[11px] font-medium text-slate-500">Search</span>
          <span className="relative block">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <input name="q" defaultValue={q} placeholder="Drawing, jobcard no., item, customer, person…"
              className="w-full rounded-md border-0 py-2 pl-8 pr-3 text-sm ring-1 ring-slate-200 focus:ring-2 focus:ring-indigo-400" />
          </span>
        </label>
        <label>
          <span className="mb-1 block text-[11px] font-medium text-slate-500">Status</span>
          <select name="status" defaultValue={status} className="rounded-md border-0 px-3 py-2 text-sm ring-1 ring-slate-200">
            {STATUS_FILTERS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
          </select>
        </label>
        <label>
          <span className="mb-1 block text-[11px] font-medium text-slate-500">Priority</span>
          <select name="priority" defaultValue={priority} className="rounded-md border-0 px-3 py-2 text-sm ring-1 ring-slate-200">
            <option value="">Any priority</option>
            <option value="URGENT">Urgent</option>
            <option value="HIGH">High</option>
            <option value="MEDIUM">Medium</option>
            <option value="LOW">Low</option>
          </select>
        </label>
        <button type="submit" className="rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500">Filter</button>
        {(q || priority || status !== "open") && <Link href={`/my-work?tab=${tab}`} className="px-2 py-2 text-sm text-slate-500 hover:text-slate-800">Reset</Link>}
      </form>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
          <span className="text-sm font-semibold text-slate-800">
            {tab === "mine" ? "Drawings assigned to me" : tab === "given" ? "Drawings I handed out" : "All drawing assignments"}
          </span>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{visible.length}</span>
          {tab === "given" && <span className="text-[11px] text-slate-400">Approve or send back submissions right here.</span>}
        </div>
        <div className="divide-y divide-slate-50">
          {visible.length === 0 && (
            <p className="px-4 py-6 text-sm text-slate-400">
              {rows.length === 0
                ? tab === "mine" ? "Nothing assigned to you yet. When drawing pages are handed to you, they appear here." : "No drawing assignments yet."
                : "Nothing matches these filters."}
            </p>
          )}
          {visible.map((a) => {
            const card = cards.get(a.attachment.refId);
            return (
              <div key={a.id}>
                {card && (
                  <div className="px-4 pt-2 text-[11px] text-slate-400">
                    {openable.has(card.id)
                      ? <Link href={`/jobcards/${card.id}`} className="font-medium text-slate-500 hover:text-indigo-700">{card.number}</Link>
                      : <span className="font-medium text-slate-500">{card.number}</span>} · {card.itemDescription}{card.party ? ` · ${card.party.name}` : ""}
                  </div>
                )}
                <AssignmentItem a={{ ...a, outputs: outputsBy.get(a.id) ?? [] }} viewerId={uid} showFile linkToJobcard canOpenJobcard={opensJobcard(a)} />
              </div>
            );
          })}
        </div>
      </div>

      {tab === "mine" && myTasks.length > 0 && (
        <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
            <span className="text-sm font-semibold text-slate-800">My operation tasks — start, submit, then wait for review</span>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{openTasks.length} open</span>
          </div>
          <OperationTasksPanel tasks={status === "any" || status === "COMPLETED" ? myTasks : openTasks.length ? openTasks : myTasks} viewerId={uid} showJobcard openJobcardIds={openJobcards} />
        </div>
      )}

      {tab === "mine" && myCards.length > 0 && (
        <div>
          <h2 className="mb-2 text-sm font-semibold text-slate-800">My projects</h2>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {myCards.map((jc) => {
              const pct = computeProgress({ ...jc, checklist: jc.checklist, operations: jc.operations });
              const body = (
                <>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-xs font-medium text-slate-400">{jc.number}</div>
                      <div className="font-bold text-slate-900">{jc.itemDescription}</div>
                    </div>
                    <Badge status={jc.status} />
                  </div>
                  <div className="mt-2 text-sm text-slate-600">{jc.party?.name ?? "internal"}</div>
                  <div className="mt-3">
                    <div className="mb-1 flex items-center justify-between text-xs text-slate-500">
                      <span>Progress</span>
                      <span className="font-semibold tabular-nums text-indigo-700">{pct}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                      <div className="h-full rounded-full bg-indigo-600" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 border-t border-slate-100 pt-2 text-xs text-slate-500">
                    <span>work: {jc.workStatus.replace("_", " ").toLowerCase()}</span>
                    <span className="text-right">good {Number(jc.qtyProduced)} / {Number(jc.qtyOrdered)}</span>
                  </div>
                </>
              );
              return openable.has(jc.id)
                ? <Link key={jc.id} href={`/jobcards/${jc.id}`} className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 transition hover:shadow-md hover:ring-indigo-200">{body}</Link>
                : <div key={jc.id} className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">{body}</div>;
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function StatCard({ icon: Icon, label, value, tone, href }: { icon: LucideIcon; label: string; value: number | string; tone: string; href?: string }) {
  const tones: Record<string, string> = {
    slate: "bg-slate-100 text-slate-700",
    indigo: "bg-indigo-50 text-indigo-700",
    amber: "bg-amber-50 text-amber-700",
    violet: "bg-violet-50 text-violet-700",
    emerald: "bg-emerald-50 text-emerald-700",
    orange: "bg-orange-50 text-orange-700",
    red: "bg-red-50 text-red-700",
  };
  const body = (
    <div className="flex items-center gap-3 rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200 transition hover:ring-indigo-200">
      <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${tones[tone]}`}><Icon className="h-4 w-4" /></div>
      <div className="min-w-0">
        <div className="text-lg font-bold tabular-nums leading-tight text-slate-900">{value}</div>
        <div className="truncate text-[11px] text-slate-500">{label}</div>
      </div>
    </div>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}
