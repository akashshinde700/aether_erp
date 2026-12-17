import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { getSessionUser, isHsnApprover } from "@/lib/auth";
import { HsnApprovalsTable, HsnRow } from "./HsnApprovalsTable";

export const dynamic = "force-dynamic";

export default async function HsnApprovalsPage() {
  const token = await getSessionUser();
  // DB-fresh decision rights: the grant can be given/taken while a session token is up to a week old.
  const me = token ? await prisma.user.findUnique({ where: { id: token.id } }) : null;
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
  const canDecide = isHsnApprover(me ?? { role: token?.role ?? "none", canApproveHsn: me?.canApproveHsn });
  return (
    <div>
      <PageHeader title="HSN Approvals" subtitle="Items whose HSN code was not known at creation — anyone may propose the code from the dropdown, but only the Admin or a user granted HSN approval access (Users screen) can approve it onto the item. The reminder notification fires one week after the item was created, then weekly until closed" />
      <HsnApprovalsTable rows={rows} canDecide={canDecide} />
    </div>
  );
}
