import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { computeProgress } from "@/lib/checklist";
import { AssignmentItem } from "@/components/AssignmentItem";
import Link from "next/link";
import { ClipboardList, HardHat, Inbox, CheckCircle2 } from "lucide-react";

export const dynamic = "force-dynamic";

/** Operator workspace — UTech's OperatorDashboard, extended with drawing
 *  assignments: my jobcards + my delegated drawings in one place. */
export default async function MyWorkPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const uid = user.id;

  const myAssignments = await prisma.assignment.findMany({
    where: { assignedToId: uid },
    orderBy: { createdAt: "desc" },
    include: {
      attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } },
      department: { select: { id: true, name: true } },
      assignedBy: { select: { id: true, name: true } },
      assignedTo: { select: { id: true, name: true, role: true } },
    },
  });
  // jobcards reachable through my drawing assignments
  const assignedCardIds = [...new Set(
    myAssignments.filter((a) => a.attachment?.refType === "JOBCARD").map((a) => a.attachment.refId),
  )];
  const myCards = await prisma.jobcard.findMany({
    where: {
      OR: [
        { assignedOperatorId: uid },
        { id: { in: assignedCardIds.length ? assignedCardIds : [-1] } },
      ],
    },
    orderBy: { id: "desc" },
    include: {
      party: { select: { name: true } },
      operations: { select: { status: true } },
    },
  });

  const openCards = myCards.filter((c) => !["COMPLETED", "CANCELLED"].includes(c.status));
  const doneCards = myCards.length - openCards.length;
  const openAssignments = myAssignments.filter((a) => !["COMPLETED", "CANCELLED"].includes(a.status));

  return (
    <div className="space-y-5">
      <PageHeader title="My Work" subtitle={`Assigned projects & drawings for ${user.name}`} />

      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard icon={ClipboardList} label="Projects assigned to me" value={myCards.length} tone="indigo" />
        <StatCard icon={HardHat} label="Open on the floor" value={openCards.length} tone="amber" />
        <StatCard icon={Inbox} label="Drawings waiting on me" value={openAssignments.length} tone="rose" />
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="border-b border-slate-100 px-4 py-3 text-sm font-semibold text-slate-800">My drawings</div>
        <div className="divide-y divide-slate-50">
          {myAssignments.length === 0 && (
            <p className="px-4 py-6 text-sm text-slate-400">No drawings delegated to you yet. When a Department Head assigns you pages, they appear here.</p>
          )}
          {myAssignments.map((a: any) => (
            <AssignmentItem key={a.id} a={a} viewerId={uid} showFile
              linkToJobcard />
          ))}
        </div>
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">My projects</h2>
          <span className="inline-flex items-center gap-1 text-xs text-slate-400">
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" /> {doneCards} completed
          </span>
        </div>
        {myCards.length === 0 ? (
          <div className="rounded-xl bg-white px-4 py-8 text-center text-sm text-slate-400 shadow-sm ring-1 ring-slate-200">
            No projects assigned to you yet. Once a supervisor assigns you to a jobcard, it will appear here.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {myCards.map((jc) => {
              const pct = computeProgress({ ...jc, checklist: jc.checklist, operations: jc.operations as any });
              return (
                <Link key={jc.id} href={`/jobcards/${jc.id}`}
                  className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 transition hover:shadow-md hover:ring-indigo-200">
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
                      <div className="h-full rounded-full bg-indigo-600 transition-all duration-500" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 border-t border-slate-100 pt-2 text-xs text-slate-500">
                    <span>work: {jc.workStatus.replace("_", " ").toLowerCase()}</span>
                    <span className="text-right">qty {Number(jc.qtyOrdered)}</span>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function StatCard({ icon: Icon, label, value, tone }: any) {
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
