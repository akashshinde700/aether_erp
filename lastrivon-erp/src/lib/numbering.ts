import { prisma, type DbClient } from "./db";

/**
 * Race-free document numbering: INV-26-00001, SO-26-00004, PO-26-00002 ...
 * Uses atomic upsert so concurrent creates never collide on the same key and
 * participates in the caller's Prisma transaction when `db` is supplied.
 */
export async function nextNumber(prefix: string, db: DbClient = prisma): Promise<string> {
  const yy = String(new Date().getFullYear()).slice(-2);
  const key = `${prefix}-${yy}`;
  const seq = await db.numberSequence.upsert({
    where: { key },
    update: { current: { increment: 1 } },
    create: { key, current: 1 },
  });
  return `${prefix}-${yy}-${String(seq.current).padStart(5, "0")}`;
}
