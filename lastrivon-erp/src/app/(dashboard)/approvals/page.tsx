import { prisma } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { PageHeader, Badge } from "@/components/ui";
import { DocActions } from "@/components/DocActions";
import { fmtMoney, fmtDate } from "@/lib/format";
import Link from "next/link";

export const dynamic = "force-dynamic";

/** One approval inbox for every workflow gate in the app (ERPNext Workflow
 *  action + "Update" list, distilled to Lastrivon's real gates):
 *  purchase orders · leave requests · quality checks. */
export default async function ApprovalsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  // approvals are the ADMIN/MANAGER workflow gate (permission matrix)
  if (user.role !== "ADMIN" && user.role !== "MANAGER") redirect("/home");

  const [pos, leaves, qcs] = await Promise.all([
    prisma.purchaseOrder.findMany({ where: { status: "PENDING_APPROVAL" }, include: { party: true }, orderBy: { id: "desc" } }),
    prisma.leaveRequest.findMany({ where: { status: "PENDING" }, include: { employee: true }, orderBy: { requestedAt: "desc" } }),
    prisma.qualityCheck.findMany({ where: { result: "PENDING" }, orderBy: { id: "desc" } }),
  ]);

  const total = pos.length + leaves.length + qcs.length;

  return (
    <div className="space-y-5">
      <PageHeader title="Approvals" subtitle={`${total} item${total === 1 ? "" : "s"} waiting on you (Admin / Manager)`} />

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <span className="text-sm font-semibold text-slate-800">Purchase orders — pending approval</span>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{pos.length}</span>
        </div>
        <div className="divide-y divide-slate-50">
          {pos.length === 0 && <p className="px-4 py-5 text-sm text-slate-400">No purchase orders awaiting approval.</p>}
          {pos.map((po) => (
            <div key={po.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Link href={`/purchase-orders/${po.id}`} className="font-medium text-indigo-700 hover:underline">{po.number}</Link>
              <span className="text-sm text-slate-600">{po.party.name}</span>
              <span className="text-xs text-slate-400">{fmtDate(po.date)}</span>
              <span className="ml-auto font-semibold tabular-nums text-slate-800">{fmtMoney(Number(po.total))}</span>
              <DocActions actions={[
                { label: "Approve", endpoint: `/api/purchase-orders/${po.id}/approve`, variant: "success" },
                { label: "Reject", endpoint: `/api/purchase-orders/${po.id}/reject`, variant: "danger" },
              ]} />
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <span className="text-sm font-semibold text-slate-800">Leave requests — pending</span>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{leaves.length}</span>
        </div>
        <div className="divide-y divide-slate-50">
          {leaves.length === 0 && <p className="px-4 py-5 text-sm text-slate-400">No leave requests awaiting approval.</p>}
          {leaves.map((l) => (
            <div key={l.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="font-medium text-slate-800">{l.employee.name}</span>
              <span className="text-xs text-slate-500">{l.employee.department ?? "-"}</span>
              <span className="text-xs text-slate-400">{fmtDate(l.fromDate)} → {fmtDate(l.toDate)}</span>
              <span className="ml-auto text-sm text-slate-600">{l.reason}</span>
              <DocActions actions={[
                { label: "Approve", endpoint: `/api/leaves/${l.id}/approve`, variant: "success" },
                { label: "Reject", endpoint: `/api/leaves/${l.id}/reject`, variant: "danger" },
              ]} />
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <span className="text-sm font-semibold text-slate-800">Quality checks — awaiting result</span>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">{qcs.length}</span>
        </div>
        <div className="divide-y divide-slate-50">
          {qcs.length === 0 && <p className="px-4 py-5 text-sm text-slate-400">No quality checks awaiting a result.</p>}
          {qcs.map((qc) => (
            <div key={qc.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Link href={`/quality/${qc.id}`} className="font-medium text-indigo-700 hover:underline">{qc.number}</Link>
              <Badge status="PENDING" />
              <span className="text-xs text-slate-400">{qc.refType} · {qc.refNo}</span>
              <span className="ml-auto" />
              <DocActions actions={[
                { label: "Pass", endpoint: `/api/quality/${qc.id}/result`, variant: "success", confirm: `Mark ${qc.number} as PASS?`, body: { result: "PASS", lineResult: "PASS" } },
                { label: "Fail", endpoint: `/api/quality/${qc.id}/result`, variant: "danger", confirm: `Mark ${qc.number} as FAIL?`, body: { result: "FAIL", lineResult: "FAIL" } },
              ]} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
