import { prisma } from "@/lib/db";
import { PageHeader, Badge } from "@/components/ui";
import { AssignmentItem } from "@/components/AssignmentItem";
import { requirePageAccess } from "@/lib/scoping";
import Link from "next/link";
import { ClipboardList, GitBranch, AlertTriangle, Layers, type LucideIcon } from "lucide-react";

export const dynamic = "force-dynamic";

/** Project Engineer workspace — engineered projects, assignment chains I started, and their department state. */
export default async function MyProjectsPage() {
  const user = await requirePageAccess("my-projects");
  const uid = user.id;

  const [chains, received, deptLoad] = await Promise.all([
    prisma.assignment.findMany({
      where: { assignedById: uid },
      orderBy: { createdAt: "desc" },
      include: {
        attachment: { select: { id: true, filename: true, category: true, refType: true, refId: true } },
        department: { select: { id: true, name: true } },
        assignedBy: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, role: true } },
      },
    }),
    prisma.assignment.findMany({
      where: { assignedToId: uid, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    }),
    prisma.assignment.groupBy({
      by: ["status"],
      where: { assignedById: uid },
      _count: { _all: true },
    }),
  ]);
  // cards I engineer, operate, or reach through drawing assignments sent to me or initiated by me
  const assignedCardIds = [...new Set([
    ...received.map((a) => a.attachment.refId),
    ...chains.filter((a) => a.attachment?.refType === "JOBCARD").map((a) => a.attachment.refId),
  ])];
  const myCards = await prisma.jobcard.findMany({
    where: {
      OR: [
        { projectEngineerId: uid },
        { assignedOperatorId: uid },
        { id: { in: assignedCardIds.length ? assignedCardIds : [-1] } },
      ],
    },
    orderBy: { id: "desc" },
    include: { party: { select: { name: true } }, operations: { select: { status: true } }, assignedOperator: { select: { id: true, name: true } } },
  });

  const counts: Record<string, number> = { ASSIGNED: 0, IN_PROGRESS: 0, COMPLETED: 0, REOPENED: 0, CANCELLED: 0 };
  for (const r of deptLoad) counts[r.status] = r._count._all;
  const now = new Date();
  const overdue = chains.filter((a) => a.dueDate && a.dueDate < now && !["COMPLETED", "CANCELLED"].includes(a.status));
  const openCards = myCards.filter((c) => !["COMPLETED", "CANCELLED"].includes(c.status));

  return (
    <div className="space-y-5">
      <PageHeader title="My Projects" subtitle={`Engineering oversight for ${user.name} — assignment chains you initiated`} />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat icon={ClipboardList} label="Projects I engineer" value={myCards.length} />
        <Stat icon={Layers} label="Open on the floor" value={openCards.length} tone="amber" />
        <Stat icon={GitBranch} label="Drawing assignments handed out" value={chains.length} />
        <Stat icon={AlertTriangle} label="Overdue chains" value={overdue.length} tone="rose" />
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 px-4 py-3">
          <span className="text-sm font-semibold text-slate-800">Assignment chains — by status</span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5 text-xs">
            {Object.entries(counts).map(([st, n]) => n > 0 && (
              <span key={st} className="inline-flex items-center gap-1.5 rounded-full bg-slate-50 px-2 py-0.5 ring-1 ring-slate-200">
                <Badge status={st} /> {n}
              </span>
            ))}
          </div>
        </div>
        <div className="divide-y divide-slate-50">
          {chains.length === 0 && (
            <p className="px-4 py-6 text-sm text-slate-400">
              No assignment chains yet — open a project below, upload assembly drawings, and use <span className="font-medium text-slate-600">Assign</span> to hand them to a Department Head.
            </p>
          )}
          {chains.map((a) => (
            <AssignmentItem key={a.id} a={a} viewerId={uid} showFile
              linkToJobcard />
          ))}
        </div>
      </div>

      <div>
        <div className="mb-2 text-sm font-semibold text-slate-800">Projects under my engineering</div>
        {myCards.length === 0 ? (
          <div className="rounded-xl bg-white px-4 py-8 text-center text-sm text-slate-400 shadow-sm ring-1 ring-slate-200">
            No projects recorded under your name yet.
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
            <table className="min-w-full divide-y divide-slate-100 text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Jobcard</th>
                  <th className="px-4 py-2.5">Customer</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Work</th>
                  <th className="px-4 py-2.5">Qty</th>
                  <th className="px-4 py-2.5">Operator</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {myCards.map((jc) => (
                  <tr key={jc.id} className="hover:bg-slate-50/60">
                    <td className="px-4 py-2.5">
                      <Link href={`/jobcards/${jc.id}`} className="font-medium text-indigo-700 hover:underline">
                        {jc.number}
                      </Link>
                      <div className="text-xs text-slate-400">{jc.itemDescription}</div>
                    </td>
                    <td className="px-4 py-2.5 text-slate-600">{jc.party?.name ?? "internal"}</td>
                    <td className="px-4 py-2.5"><Badge status={jc.status} /></td>
                    <td className="px-4 py-2.5"><Badge status={jc.workStatus} /></td>
                    <td className="px-4 py-2.5 tabular-nums text-slate-600">{Number(jc.qtyOrdered)}</td>
                    <td className="px-4 py-2.5 text-slate-600">{jc.assignedOperator?.name ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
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
