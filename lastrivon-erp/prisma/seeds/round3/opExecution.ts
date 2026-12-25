import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../../src/lib/auth";
import { todayISO } from "../../../src/lib/format";
import { parseOperationEntry, recordOperationEntryTx } from "../../../src/server/api/operationEntries";
import type { SeedCtx } from "../types";

/**
 * Round 3 · B7 opExecution: shop-floor output on the released demo work order (seedR3WorkOrders
 * releases it; found by releasedAt).
 *
 * - its first operation: two shifts of output (the second completes the operation), on the work
 *   centre's machine, booked by the manager for an operator of the operation's department;
 * - its second operation: started by a partial entry (some parts waiting for rework), left running.
 *
 * Everything goes through the B7 engine (recordOperationEntryTx), so qtyIn, the tolerance cap,
 * actualHours, the audit trail and the auto-start / completion effects are the real ones. Idempotent:
 * nothing is written when the jobcard already has entries. Fictional data only.
 */
const EMAIL = (local: string) => `${local}@shreeforge.example.com`;
const TX = { timeout: 60_000, maxWait: 20_000 };
type Tx = Prisma.TransactionClient;

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser | null> {
  const u = await ctx.prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, departmentId: true, isActive: true },
  });
  return u && u.isActive ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
}

/** One transaction per step; a failing step is reported and skipped (the rest of the seed goes on). */
async function step(ctx: SeedCtx, name: string, fn: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await ctx.prisma.$transaction(fn, TX);
  } catch (e) {
    const message = e instanceof Response ? `HTTP ${e.status}` : e instanceof Error ? e.message : String(e);
    console.warn(`seedR3OpExecution: ${name} skipped — ${message}`);
  }
}

/** The later of two business days, as "YYYY-MM-DD" (entries can't be dated before the jobcard). */
const dayNotBefore = (day: Date, floor: Date) => {
  const a = todayISO(day);
  const b = todayISO(floor);
  return a < b ? b : a;
};

export async function seedR3OpExecution(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  const manager = (await sessionUser(ctx, EMAIL("manager"))) ?? (await sessionUser(ctx, EMAIL("admin")));
  if (!manager) return;
  const jc = await prisma.jobcard.findFirst({
    where: { releasedAt: { not: null }, status: { notIn: ["COMPLETED", "CANCELLED"] } },
    orderBy: { id: "asc" },
    select: {
      id: true, number: true, date: true, qtyOrdered: true,
      operations: { orderBy: [{ sequence: "asc" }, { id: "asc" }], select: { id: true, sequence: true, departmentId: true, workCenterId: true, status: true, _count: { select: { assignees: true } } } },
    },
  });
  if (!jc || jc.operations.length < 2) return;
  if (await prisma.jobcardOperationEntry.count({ where: { operation: { jobcardId: jc.id } } })) return;
  const [first, second] = jc.operations;
  if (first.status !== "NOT_STARTED" || second.status !== "NOT_STARTED" || first._count.assignees || second._count.assignees) return;

  const qty = Math.max(1, Math.floor(Number(jc.qtyOrdered)));
  const operatorFor = async (departmentId: number | null) => (await prisma.user.findFirst({
    where: { isActive: true, role: "OPERATOR", ...(departmentId ? { departmentId } : {}) },
    orderBy: { id: "asc" },
    select: { id: true },
  }))?.id ?? null;
  const machineFor = async (workCenterId: number | null) => workCenterId
    ? (await prisma.machine.findFirst({
      where: { status: "ACTIVE", workCenterId, downtimes: { none: { endAt: null } } },
      orderBy: { code: "asc" },
      select: { id: true },
    }))?.id ?? null
    : null;

  const book = (opId: number, body: Record<string, unknown>) => async (tx: Tx) => {
    await recordOperationEntryTx(tx, opId, parseOperationEntry(body), manager);
  };

  // 1. First operation: two shifts, the second completes it.
  const op1Operator = await operatorFor(first.departmentId);
  const op1Machine = await machineFor(first.workCenterId);
  const firstShift = Math.max(1, Math.round(qty * 0.6));
  await step(ctx, `${jc.number} op ${first.sequence} first shift`, book(first.id, {
    date: dayNotBefore(ctx.daysAgo(2), jc.date), qtyGood: firstShift, hours: 3.5,
    machineId: op1Machine, operatorId: op1Operator, remarks: "First shift — cut to length and deburred",
  }));
  if (qty > firstShift) {
    await step(ctx, `${jc.number} op ${first.sequence} second shift`, book(first.id, {
      date: dayNotBefore(ctx.daysAgo(1), jc.date), qtyGood: qty - firstShift, hours: 2.5,
      machineId: op1Machine, operatorId: op1Operator, remarks: "Second shift — balance of the lot", complete: true,
    }));
  } else {
    await step(ctx, `${jc.number} op ${first.sequence} completion`, book(first.id, { hours: 0.5, remarks: "Lot closed", complete: true }));
  }

  // 2. Second operation: a partial entry starts it; two parts wait for rework.
  const op2Operator = await operatorFor(second.departmentId);
  const op2Machine = await machineFor(second.workCenterId);
  const partial = Math.max(1, Math.floor(qty * 0.4));
  await step(ctx, `${jc.number} op ${second.sequence} partial`, book(second.id, {
    date: dayNotBefore(ctx.daysAgo(0), jc.date), qtyGood: partial, qtyRework: qty >= 10 ? 2 : 0, hours: 4,
    machineId: op2Machine, operatorId: op2Operator, remarks: "Tack-welded and checked for squareness; 2 joints to re-fit",
  }));
}
