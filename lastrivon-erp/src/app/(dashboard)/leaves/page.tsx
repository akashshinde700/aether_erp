import { requirePageAccess } from "@/lib/scoping";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { DataTable } from "@/components/DataTable";
import { DocActions } from "@/components/DocActions";
import { PageHeader, LinkButton } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function LeavesPage() {
  const user = await requirePageAccess("leaves");
  const canWrite = can(user.role, "leaves", "write");
  const canApprove = isManager(user);
  const rows = await prisma.leaveRequest.findMany({ orderBy: { requestedAt: "desc" }, include: { employee: true } });
  const data = rows.map((l) => ({ id: l.id, employee: l.employee.name, department: l.employee.department ?? "-", fromDate: l.fromDate, toDate: l.toDate, reason: l.reason, status: l.status }));
  return (
    <div>
      <PageHeader title="Leave Requests" subtitle="Approve or reject (Admin and Manager roles)"
        actions={canWrite ? <LinkButton href="/leaves/new" label="New Leave Request" /> : undefined} />
      <DataTable rows={data} searchKeys={["employee", "reason"]}
        columns={[
          { key: "employee", label: "Employee", type: "strong" },
          { key: "department", label: "Department" },
          { key: "fromDate", label: "From", type: "date" },          { key: "toDate", label: "To", type: "date" },          { key: "reason", label: "Reason" },
          { key: "status", label: "Status", type: "status" },
        ]} />
      {canApprove && (
        <div className="mt-4 space-y-1">
          {data.filter((r) => r.status === "PENDING").map((r) => (
            <div key={r.id} className="flex items-center justify-between rounded-lg bg-amber-50/60 px-4 py-2 text-sm ring-1 ring-amber-200">
              <span>{r.employee} · {r.reason}</span>
              <LeaveActions id={r.id} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function LeaveActions({ id }: { id: number }) {
  return (
    <DocActions actions={[
      { label: "Approve", endpoint: `/api/leaves/${id}/approve`, variant: "success" },
      { label: "Reject", endpoint: `/api/leaves/${id}/reject`, variant: "danger" },
    ]} />
  );
}
