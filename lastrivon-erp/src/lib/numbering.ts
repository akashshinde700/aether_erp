import { prisma, type DbClient } from "./db";
import { todayISO } from "./format";

/**
 * Race-free document numbering: INV-26-00001, SO-26-00004, PO-26-00002 ...
 * Uses atomic upsert so concurrent creates never collide on the same key and
 * participates in the caller's Prisma transaction when `db` is supplied.
 */
export async function nextNumber(prefix: string, db: DbClient = prisma, now: Date = new Date()): Promise<string> {
  // Business (IST) calendar year, not the server-local clock: a UTC server would
  // otherwise keep numbering with the old year until 05:30 IST on 1 January.
  const yy = todayISO(now).slice(2, 4);
  const key = `${prefix}-${yy}`;
  const seq = await db.numberSequence.upsert({
    where: { key },
    update: { current: { increment: 1 } },
    create: { key, current: 1 },
  });
  return `${prefix}-${yy}-${String(seq.current).padStart(5, "0")}`;
}
