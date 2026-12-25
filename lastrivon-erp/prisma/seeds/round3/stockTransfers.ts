import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../../src/lib/auth";
import { todayISO } from "../../../src/lib/format";
import { createTransferTx, postTransferTx } from "../../../src/server/api/stockTransfers";
import type { SeedCtx } from "../types";

/**
 * Round 3 · A4 stockTransfers: stock transfer demo rows, written through the real logic
 * (src/server/api/stockTransfers.ts) so the number, lines, ledger movements (TRANSFER_OUT /
 * TRANSFER_IN, no journal) and audit rows match what the app records. Idempotent (each part is
 * skipped when its row already exists) and demo-only: fictional reasons, small quantities so later
 * seeds keep their stock.
 *
 * 1. A POSTED transfer from the main store WH-MAIN to the raw-material store WH-RM: surplus M16
 *    bolts sent back to the raw-material store, dated today. The quantity is small (40, or a third
 *    of the free stock when less is there) and never touches what reservations pin to WH-MAIN, so
 *    later seeds and demos drawing on the main store keep most of its bolts.
 * 2. A DRAFT transfer from WH-RM to WH-MAIN of M16 nuts, the store hand-over the DN80 material
 *    requirement needs (the nuts sit in the raw-material store), so the list shows a draft too.
 */
const EMAIL = (local: string) => `${local}@shreeforge.example.com`;
const TX = { timeout: 60_000, maxWait: 20_000 };
type Tx = Prisma.TransactionClient;

const POSTED_ITEM = "HW-BOLT-M16";
const POSTED_QTY = 40;
const POSTED_REASON = "Surplus M16 bolts back to the raw-material store after the flange assembly batch";
const DRAFT_ITEM = "HW-NUT-M16";
const DRAFT_QTY = 50;
const DRAFT_REASON = "M16 nuts for the DN80 replacement flanges: the main store has none; move a box across before the issue";

const r3 = (n: number) => Math.round(n * 1000) / 1000;

async function sessionUser(ctx: SeedCtx, email: string): Promise<SessionUser | null> {
  const u = await ctx.prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, departmentId: true, isActive: true },
  });
  return u && u.isActive ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
}

/** One seed step in its own transaction; a failure is logged and the rest of the seed carries on. */
async function step(ctx: SeedCtx, name: string, fn: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await ctx.prisma.$transaction(fn, TX);
  } catch (e) {
    console.warn(`seedR3StockTransfers: ${name} skipped — ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** On-hand stock of an item in a store less what open reservations pin to that store. */
async function freeIn(tx: Tx, itemId: number, warehouseId: number): Promise<number> {
  // Sequential on purpose: queries inside an interactive transaction must not run in parallel.
  const agg = await tx.stockLedger.aggregate({ where: { itemId, warehouseId }, _sum: { qtyIn: true, qtyOut: true } });
  const pinned = await tx.stockReservation.findMany({ where: { itemId, warehouseId, status: "ACTIVE" }, select: { qty: true, consumedQty: true } });
  const onHand = Number(agg._sum.qtyIn ?? 0) - Number(agg._sum.qtyOut ?? 0);
  const held = pinned.reduce((s, r) => s + Math.max(0, Number(r.qty) - Number(r.consumedQty)), 0);
  return r3(onHand - held);
}

export async function seedR3StockTransfers(ctx: SeedCtx): Promise<void> {
  const { prisma, whIds, itemIds } = ctx;
  const admin = await sessionUser(ctx, EMAIL("admin"));
  const staff = (await sessionUser(ctx, EMAIL("staff"))) ?? (await sessionUser(ctx, EMAIL("manager"))) ?? admin;
  const main = whIds["WH-MAIN"] ?? null;
  const rm = whIds["WH-RM"] ?? null;
  if (!staff || !main || !rm) {
    console.warn("seedR3StockTransfers: skipped — the staff user or the WH-MAIN / WH-RM stores are missing");
    return;
  }
  const day = todayISO();

  // 1. Posted WH-MAIN → WH-RM.
  const bolt = itemIds[POSTED_ITEM] ?? null;
  const postedExists = await prisma.stockTransfer.findFirst({ where: { reason: POSTED_REASON }, select: { id: true } });
  if (!postedExists && bolt) {
    await step(ctx, "posted transfer", async (tx) => {
      const free = await freeIn(tx, bolt, main);
      const qty = free >= POSTED_QTY * 3 ? POSTED_QTY : Math.floor(free / 3);
      if (qty < 10) {
        console.warn(`seedR3StockTransfers: posted transfer skipped — only ${free} ${POSTED_ITEM} free in WH-MAIN`);
        return;
      }
      const created = await createTransferTx(tx, {
        fromWarehouseId: main,
        toWarehouseId: rm,
        date: day,
        reason: POSTED_REASON,
        lines: [{ itemId: bolt, qty, notes: "Rack B2 → bin RM-14" }],
      }, staff);
      await postTransferTx(tx, created.id, staff);
    });
  }

  // 2. Draft WH-RM → WH-MAIN (no stock moves until it is posted).
  const nut = itemIds[DRAFT_ITEM] ?? null;
  const draftExists = await prisma.stockTransfer.findFirst({ where: { reason: DRAFT_REASON }, select: { id: true } });
  if (!draftExists && nut) {
    await step(ctx, "draft transfer", async (tx) => {
      const free = await freeIn(tx, nut, rm);
      if (free < DRAFT_QTY) {
        console.warn(`seedR3StockTransfers: draft transfer skipped — only ${free} ${DRAFT_ITEM} free in WH-RM`);
        return;
      }
      await createTransferTx(tx, {
        fromWarehouseId: rm,
        toWarehouseId: main,
        date: day,
        reason: DRAFT_REASON,
        lines: [{ itemId: nut, qty: DRAFT_QTY }],
      }, staff);
    });
  }
}
