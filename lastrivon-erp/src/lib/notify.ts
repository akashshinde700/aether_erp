import type { Role } from "@prisma/client";
import { prisma, type DbClient } from "./db";
import { isRoleName } from "./permissions";

export type NotificationInput = {
  type?: string;
  title: string;
  body?: string | null;
  link?: string | null;
};

/** Create one notification row per distinct active target user id. */
export async function notifyUsers(
  userIds: number[],
  n: NotificationInput,
  db: DbClient = prisma,
): Promise<void> {
  const ids = [...new Set(userIds)].filter((x) => Number.isSafeInteger(x) && x > 0);
  if (!ids.length) return;
  await db.notification.createMany({
    data: ids.map((userId) => ({
      userId,
      type: n.type || "INFO",
      title: n.title,
      body: n.body ?? null,
      link: n.link ?? null,
    })),
  });
}

/** Fan out a notification to every active user holding one of the given roles. */
export async function notifyRoles(
  roles: Role[],
  n: NotificationInput,
  db: DbClient = prisma,
): Promise<void> {
  const valid = roles.filter((r) => isRoleName(r));
  if (!valid.length) return;
  const users = await db.user.findMany({
    where: { role: { in: valid }, isActive: true },
    select: { id: true },
  });
  await notifyUsers(
    users.map((u) => u.id),
    n,
    db,
  );
}
