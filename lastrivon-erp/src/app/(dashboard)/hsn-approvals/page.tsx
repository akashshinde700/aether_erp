import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { isHsnApprover } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { requirePageAccess } from "@/lib/scoping";
import { HsnApprovalsTable, HsnRow } from "./HsnApprovalsTable";

export const dynamic = "force-dynamic";

export default async function HsnApprovalsPage() {
  // DB-fresh active session and HSN approval rights (cannot rely on stale JWT claim).
  const me = await requirePageAccess("hsn-approvals");
  const [tasks, users] = await Promise.all([
    prisma.hsnTask.findMany({ orderBy: { dueAt: "asc" }, include: { item: true } }),
    prisma.user.findMany({ select: { id: true, name: true } }),
  ]);
  const nameOf = new Map(users.map((u) => [u.id, u.name]));
  const rows: HsnRow[] = tasks.map((t) => ({
    id: t.id,
    itemCode: t.item.code,
    itemName: t.item.name,
    itemId: t.itemId,
    status: t.status,
    urgency: t.urgency,
    hsn: t.hsn,
    requestedBy: t.requestedById ? nameOf.get(t.requestedById) ?? "?" : "—",
    approvedBy: t.approvedById ? nameOf.get(t.approvedById) ?? "?" : null,
    requestedAt: new Date(t.requestedAt).toISOString(),
    dueAt: new Date(t.dueAt).toISOString(),
    notifiedAt: t.notifiedAt ? new Date(t.notifiedAt).toISOString() : null,
  }));
  const canDecide = isHsnApprover({ role: me.role, canApproveHsn: me.canApproveHsn ?? false });
  const canSubmit = can(me.role, "hsn-approvals", "write");
  return (
    <div>
      <PageHeader title="HSN Approvals" subtitle="Items whose HSN code was not known at creation — authorized users may propose the code from the dropdown, and only the Admin or a user granted HSN approval access (Users screen) can approve it onto the item. The reminder notification fires one week after the item was created, then weekly until closed" />
      <HsnApprovalsTable rows={rows} canDecide={canDecide} canSubmit={canSubmit} now={new Date().toISOString()} />
    </div>
  );
}
