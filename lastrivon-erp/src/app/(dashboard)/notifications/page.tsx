import { requirePageAccess } from "@/lib/scoping";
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
  const data = rows.map((n) => ({
    id: n.id, type: n.type, title: n.title, body: n.body ?? "",
    link: n.link ?? "/notifications", isRead: n.isRead,
    createdAt: new Date(n.createdAt).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" }),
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
