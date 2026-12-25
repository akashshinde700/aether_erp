import { fmtDateTime } from "@/lib/format";
import { requirePageAccess } from "@/lib/scoping";
import { canOpen } from "@/lib/actionCenter";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui";
import { NotificationsList } from "./NotificationsList";
import { Badge } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const user = await requirePageAccess("notifications");
  const rows = await prisma.notification.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  // A link the role can't open (a project notice to an operator) would only send it home: the list stands in.
  const data = rows.map((n) => ({
    id: n.id, type: n.type, title: n.title, body: n.body ?? "",
    link: n.link && canOpen(user.role, n.link) ? n.link : "/notifications", isRead: n.isRead,
    createdAt: fmtDateTime(n.createdAt),
  }));
  const unread = data.filter((d) => !d.isRead).length;
  return (
    <div>
      <PageHeader title="Notifications" subtitle={`${unread} unread of ${data.length} — assignment, approval and workflow events`}
        actions={unread > 0 ? <Badge status="URGENT" label={`${unread} unread`} /> : undefined} />
      <NotificationsList rows={data} />
    </div>
  );
}
