import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../../src/lib/auth";
import { audit } from "../../../src/lib/api";
import { buildRequirement, reserveForRequirement } from "../../../src/lib/materialRequirements";
import { RES_REF, reserve } from "../../../src/lib/reservations";
import type { SeedCtx } from "../types";

/**
 * Round 3 · A3 reservationsAndMr: stock reservation and material requirement demo rows, written
 * through the real logic (src/lib/materialRequirements.ts, src/lib/reservations.ts) so numbers,
 * line maths, reservations and audit rows match what the app itself records. The stock ledger is
 * not touched. Idempotent (each part is skipped when its row already exists) and demo-only:
 * fictional notes, no flag switched on, quantities kept small so later seeds keep their stock.
 *
 * 1. A MANUAL material requirement (staff user) for three DN80 flanges on the approved BOM
 *    BOM-FL-DN80, issued from the main store WH-MAIN: the M16 bolts are reserved there, while the
 *    SS316 bar and the M16 nuts are short in that store (they sit in the raw-material store, so
 *    the detail page shows them as free in other stores — a transfer, not a purchase).
 * 2. A manual hold (manager) of 20 pairs of gloves in the raw-material store WH-RM, kept aside
 *    for a maintenance job, so the reservations list, item availability and the "who holds it"
 *    panel have a row of every kind.
 */
const EMAIL = (local: string) => `${local}@shreeforge.example.com`;
const TX = { timeout: 60_000, maxWait: 20_000 };
type Tx = Prisma.TransactionClient;

const MR_BOM_CODE = "BOM-FL-DN80";
const MR_QTY = 3;
const MR_NOTES = "Three DN80 flanges for a replacement order: machine from the main store; move bar and nuts across from the raw-material store before issue.";
const HOLD_ITEM = "CON-GLOVES";
const HOLD_QTY = 20;
const HOLD_NOTES = "Kept aside for the furnace relining job next week: maintenance asked the store to hold 20 pairs.";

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
    console.warn(`seedR3Reservations: ${name} skipped — ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function seedR3Reservations(ctx: SeedCtx): Promise<void> {
  const { prisma, whIds, itemIds } = ctx;
  const admin = await sessionUser(ctx, EMAIL("admin"));
  const staff = (await sessionUser(ctx, EMAIL("staff"))) ?? admin;
  const manager = (await sessionUser(ctx, EMAIL("manager"))) ?? admin;

  // 1. MANUAL material requirement with a partial reservation.
  const mrExists = await prisma.materialRequirement.findFirst({ where: { source: "MANUAL" }, select: { id: true } });
  const store = whIds["WH-MAIN"] ?? null;
  if (!mrExists && staff && store) {
    const bom =
      (await prisma.bom.findFirst({ where: { code: MR_BOM_CODE, isActive: true }, select: { id: true } })) ??
      (await prisma.bom.findFirst({ where: { isActive: true, projectId: null }, orderBy: { id: "asc" }, select: { id: true } }));
    if (bom) {
      await step(ctx, "manual material requirement", async (tx) => {
        const ref = await buildRequirement(tx, { source: "MANUAL", bomId: bom.id, qty: MR_QTY, warehouseId: store, notes: MR_NOTES }, staff);
        await reserveForRequirement(tx, ref.id, staff);
      });
    }
  }

  // 2. Manual hold.
  const holdExists = await prisma.stockReservation.findFirst({ where: { refType: RES_REF.MANUAL }, select: { id: true } });
  const holdItem = itemIds[HOLD_ITEM];
  const holdStore = whIds["WH-RM"];
  if (!holdExists && manager && holdItem && holdStore) {
    await step(ctx, "manual hold", async (tx) => {
      const res = await reserve(
        tx,
        { itemId: holdItem, warehouseId: holdStore, qty: HOLD_QTY, refType: RES_REF.MANUAL, refId: 0, notes: HOLD_NOTES, allowShort: true },
        manager,
      );
      if (!res.reservationId) return;
      // A manual hold refers to itself (as POST /stock-reservations records it).
      await tx.stockReservation.update({ where: { id: res.reservationId }, data: { refId: res.reservationId } });
      await audit(manager.email, "CREATE", "StockReservation", res.reservationId, tx, {
        userId: manager.id,
        details: {
          item: HOLD_ITEM, warehouse: "WH-RM", qty: res.reserved, asked: HOLD_QTY, short: res.short,
          refType: RES_REF.MANUAL, ref: "Manual hold", notes: HOLD_NOTES, seeded: true,
        },
      });
    });
  }
}
