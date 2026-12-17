import { prisma } from "./db";

/**
 * UTech NotificationBell parity: rows per target user; the bell polls
 * /api/notifications/unread-count and the drawer lists them per user.
 */
export async function notifyUsers(
  userIds: number[],
  n: { type?: string; title: string; body?: string | null; link?: string | null },
) {
  const ids = [...new Set(userIds)].filter((x) => Number.isFinite(x) && x > 0);
  if (!ids.length) return;
  await prisma.notification.createMany({
    data: ids.map((userId) => ({
      userId,
      type: n.type || "INFO",
      title: n.title,
      body: n.body ?? null,
      link: n.link ?? null,
    })),
  });
}

/** Fan out to every active user holding one of the given roles (approvals etc.). */
export async function notifyRoles(
  roles: string[],
  n: { type?: string; title: string; body?: string | null; link?: string | null },
) {
  const users = await prisma.user.findMany({
    where: { role: { in: roles as any[] }, isActive: true },
    select: { id: true },
  });
  return notifyUsers(users.map((u) => u.id), n);
}
