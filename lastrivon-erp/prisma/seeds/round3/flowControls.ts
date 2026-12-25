import type { Prisma } from "@prisma/client";
import type { SeedCtx } from "../types";
import { CONTROL_FLAGS } from "../../../src/lib/controlsMeta";
import { SEED_FLAGS } from "../../../src/components/controls/meta";

/**
 * Round 3 · A1 controlsAdmin: runs LAST, after every other seed, and leaves exactly the four
 * e2e-safe flags on (enforceQcGate, poMakerChecker, requireStockEntryApproval, enforceThreeWayMatch);
 * every other gate is set off. Admin is exempt from PO maker-checker, opening stock needs no
 * approval, no e2e item is QC required and the e2e header-only bill equals its GRN value, so the
 * round-1/2 e2e flow keeps working. The books are never locked by the seed.
 */
export async function seedR3FlowControls(ctx: SeedCtx): Promise<void> {
  const company = await ctx.prisma.company.findFirst({ orderBy: { id: "asc" }, select: { id: true } });
  if (!company) return;
  const data: Prisma.CompanyUpdateInput = { booksLockedUntil: null, booksLockedById: null, booksLockedAt: null, booksLockReason: null };
  for (const flag of CONTROL_FLAGS) data[flag] = SEED_FLAGS.includes(flag);
  await ctx.prisma.company.update({ where: { id: company.id }, data });
}
