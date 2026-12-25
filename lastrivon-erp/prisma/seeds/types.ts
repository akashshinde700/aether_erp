import type { PrismaClient } from "@prisma/client";

/** What the main seed (prisma/seed.ts) hands to each module seed after the core data exists. */
export type SeedCtx = {
  prisma: PrismaClient;
  /** Two-digit financial-year suffix used in document numbers, e.g. "26" → DLC-26-00001. */
  YY: string;
  D: (iso: string) => Date;
  daysAgo: (n: number) => Date;
  /** User ids by login email (admin@…, manager@…, staff@…, pe.rahul@…, dh.suresh@…, op.ganesh@…). */
  users: Record<string, number>;
  /** Party ids by party code (C-0001…, S-0001…). */
  partyIds: Record<string, number>;
  /** Item ids by item code. */
  itemIds: Record<string, number>;
  /** Warehouse ids by warehouse code. */
  whIds: Record<string, number>;
  /** Department ids by department code (MCH, FAB, …). */
  deptIds: Record<string, number>;
};

/**
 * Sets a document-number sequence so nextNumber(prefix) continues after the seeded rows.
 * Key format matches lib/numbering.ts: `${prefix}-${YY}`.
 */
export async function setSequence(ctx: SeedCtx, prefix: string, current: number): Promise<void> {
  const key = `${prefix}-${ctx.YY}`;
  await ctx.prisma.numberSequence.upsert({ where: { key }, update: { current }, create: { key, current } });
}
