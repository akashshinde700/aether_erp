import type { Prisma } from "@prisma/client";
import type { SessionUser } from "../../../src/lib/auth";
import { audit } from "../../../src/lib/api";
import { hasGrant } from "../../../src/lib/grants";
import { nextNumber } from "../../../src/lib/numbering";
import { raiseIndentForShortage } from "../../../src/lib/materialRequirements";
import { jobcardAccessError } from "../../../src/lib/scoping";
import { atpSummary } from "../../../src/lib/reservations";
import { explodeBom } from "../../../src/lib/bom";
import { releaseWorkOrderTx } from "../../../src/server/api/workOrders";
import type { SeedCtx } from "../types";

/**
 * Round 3 · B6 workOrders: work-order release demo rows, written through the real release logic
 * (src/server/api/workOrders.ts releaseWorkOrderTx inside the seed's own transaction) so the MR
 * numbers, reservations, notes and audit rows match what the app records. No Company flag is
 * switched on; the stock ledger is not touched. Idempotent: each part is skipped when its row exists.
 *
 * 1. Released work order with MR and reservations: the DRAFT pipe-spool jobcard planned from
 *    BOM-PIPE-SPOOL-DN50 (legacy "BOM" note, routed operations with planned dates). The release
 *    links the BOM as Jobcard.bomId, raises the WO_RELEASE material requirement and reserves the
 *    flange-blank bar, the pipe and the bolts in full. Released by the Production Manager persona
 *    (PE + RELEASE_WO) when that user owns the jobcard, else by the manager. B7's seed books
 *    operation entries on this jobcard (find it by releasedAt).
 * 2. MATERIAL_SHORT work order with its indent: a new jobcard for EN8 shafts (BOM-SH-40, 3% scrap),
 *    the lot sized above the free bar stock (at least 600 shafts) so the release is short. Released
 *    with the shortage noted, then the shortage indent is raised for the missing bars, as "Raise an
 *    indent for release shortages" would.
 */
const EMAIL = (local: string) => `${local}@shreeforge.example.com`;
const TX = { timeout: 60_000, maxWait: 20_000 };
type Tx = Prisma.TransactionClient;

const SPOOL_BOM = "BOM-PIPE-SPOOL-DN50";
const SHAFT_BOM = "BOM-SH-40";
const SHAFT_QTY = 600;
const SHAFT_DESC = "EN8 shafts Ø40 — rate-contract lot for the conveyor rollers";
const SHAFT_REMARK = "Seed: work order released with material short (rate-contract lot)";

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
    console.warn(`seedR3WorkOrders: ${name} skipped — ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The persona who releases: the Production Manager when they hold RELEASE_WO and see the jobcard. */
async function releaserFor(
  ctx: SeedCtx,
  jc: { id: number; assignedOperatorId: number | null; projectEngineerId: number | null },
  fallback: SessionUser | null,
): Promise<SessionUser | null> {
  const pe = await sessionUser(ctx, EMAIL("pe.rahul"));
  if (pe && (await hasGrant(pe, "RELEASE_WO", ctx.prisma)) && !(await jobcardAccessError(pe, jc, ctx.prisma))) return pe;
  return fallback;
}

/** A lot of at least SHAFT_QTY that needs more of the BOM's first material than is free, rounded up to 50. */
async function shortLotQty(tx: Tx, bomId: number): Promise<number> {
  const { leaves } = await explodeBom(bomId, 1, tx);
  const first = leaves.find((l) => Number(l.qtyPlanned) > 0);
  if (!first) return SHAFT_QTY;
  const free = Math.max(0, (await atpSummary([first.itemId], tx)).get(first.itemId)?.atp ?? 0);
  const coverable = Math.floor(free / Number(first.qtyPlanned));
  return Math.max(SHAFT_QTY, Math.ceil((coverable + 25) / 50) * 50);
}

export async function seedR3WorkOrders(ctx: SeedCtx): Promise<void> {
  const { prisma, itemIds, partyIds } = ctx;
  const admin = await sessionUser(ctx, EMAIL("admin"));
  const manager = (await sessionUser(ctx, EMAIL("manager"))) ?? admin;

  // 1. Released work order with a fully reserved MR.
  const releasedExists = await prisma.jobcard.findFirst({ where: { releasedAt: { not: null } }, select: { id: true } });
  if (!releasedExists && manager) {
    const spoolBom = await prisma.bom.findFirst({ where: { code: SPOOL_BOM, isActive: true }, select: { id: true, finishedItemId: true } });
    const spool = spoolBom
      ? await prisma.jobcard.findFirst({
        where: {
          status: "DRAFT", releasedAt: null, itemId: spoolBom.finishedItemId,
          OR: [{ bomId: spoolBom.id }, { notes: { some: { kind: "BOM", body: { startsWith: `Planned from BOM ${SPOOL_BOM} — ` } } } }],
        },
        orderBy: { id: "asc" },
        select: { id: true, assignedOperatorId: true, projectEngineerId: true },
      })
      : null;
    if (spool) {
      const by = await releaserFor(ctx, spool, manager);
      if (by) {
        await step(ctx, "released work order", async (tx) => {
          await releaseWorkOrderTx(tx, spool.id, { notes: "Material reserved from the raw-material store for the full lot." }, by);
        });
      }
    }
  }

  // 2. A work order released with material short, and its shortage indent.
  const shortExists = await prisma.jobcard.findFirst({ where: { remarks: SHAFT_REMARK }, select: { id: true } });
  const shaftItem = itemIds["FG-SHAFT-EN8-40"];
  if (!shortExists && manager && shaftItem) {
    const bom = await prisma.bom.findFirst({ where: { code: SHAFT_BOM, isActive: true, finishedItemId: shaftItem }, select: { id: true, code: true, name: true, revision: true } });
    const customer = partyIds["C-0003"] ?? partyIds["C-0001"] ?? null;
    if (bom) {
      await step(ctx, "material-short work order", async (tx) => {
        const qty = await shortLotQty(tx, bom.id);
        const number = await nextNumber("JC", tx);
        const start = ctx.daysAgo(-2);
        const end = ctx.daysAgo(-12);
        const jc = await tx.jobcard.create({
          data: {
            number, date: ctx.daysAgo(0), partyId: customer, itemId: shaftItem, itemDescription: SHAFT_DESC,
            qtyOrdered: qty, status: "DRAFT", priority: "HIGH", remarks: SHAFT_REMARK,
            startDate: start, endDate: end, bomId: bom.id,
            operations: {
              create: [
                { sequence: 1, processName: "Bar cutting", machineName: "Bandsaw BS-260", estimatedHours: 10, status: "NOT_STARTED" },
                { sequence: 2, processName: "CNC turning", machineName: "CNC Turning Centre LT-20", estimatedHours: 60, status: "NOT_STARTED" },
                { sequence: 3, processName: "Final inspection", estimatedHours: 6, inspectionRequired: true, status: "NOT_STARTED" },
              ],
            },
          },
          select: { id: true, number: true },
        });
        await tx.jobcardNote.create({
          data: { jobcardId: jc.id, kind: "BOM", authorId: manager.id, body: `Planned from BOM ${bom.code} — ${bom.name} (rev ${bom.revision}) for ${qty} unit(s)` },
        });
        await audit(manager.email, "CREATE", "Jobcard", jc.id, tx, { userId: manager.id, details: { bom: bom.code, operations: 3, seed: true } });
        const out = await releaseWorkOrderTx(tx, jc.id, { notes: "Released so cutting can start on the bars in stock." }, manager);
        if (out.released && out.mr && out.shortages.length) {
          const indent = await raiseIndentForShortage(tx, out.mr.id, manager);
          if (indent.number) {
            const note = await tx.jobcardNote.findFirst({ where: { jobcardId: jc.id, kind: "MATERIAL_SHORT" }, orderBy: { id: "desc" }, select: { id: true, body: true } });
            if (note) await tx.jobcardNote.update({ where: { id: note.id }, data: { body: `${note.body} · shortage indent ${indent.number}`.slice(0, 1000) } });
          }
        }
      });
    }
  }
}
