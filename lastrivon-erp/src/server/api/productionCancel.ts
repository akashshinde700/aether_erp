/**
 * Round 3 · B8a issueGates — POST /production/:id/cancel {reason} (route: production write).
 *
 * - PLANNED / IN_PROGRESS → CANCELLED (nothing was posted). Any production writer within their row
 *   scope (productionBatchAccessError) may do it.
 * - COMPLETED → CANCELLED by reversal only, Admin / Manager (403 otherwise):
 *   - every stock row the batch posted (PRODUCTION_IN / PRODUCTION_REWORK_IN output,
 *     PRODUCTION_CONSUME / PRODUCTION_REWORK_CONSUME materials) is mirrored on the reversal day
 *     (today, IST): PRODUCTION_CANCEL_OUT takes the output back out of the store it went into and
 *     PRODUCTION_CANCEL_IN puts the materials back into the stores they were consumed from;
 *   - 409 when the finished goods were used (the store no longer holds them, or they are reserved
 *     for another document), when a rework batch of it exists, when lots were recorded for it, when
 *     a gate QC exists for it (pending or decided: its output is settled through QC), or when its
 *     work order is completed;
 *   - the jobcard's qtyProduced / qtyRejected are decremented (never below 0);
 *   - Company books lock: assertBooksOpen on the reversal day;
 *   - the bay material the batch consumed is taken off its work order's issue-slip lines again
 *     (unmarkBayConsumptionTx, the undo of the FIFO marks made at completion).
 * Production is value-neutral inside Stock (no journal), so the reversal posts none either — except
 * the batch's variance journal (Company.postProductionVariance at completion), which is reversed on
 * the reversal day (reverseProductionVarianceTx; nothing when none was posted).
 */
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, ok } from "@/lib/api";
import { postMovement } from "@/lib/stock";
import { assertBooksOpen } from "@/lib/controls";
import { assertAvailable } from "@/lib/reservations";
import { businessDay, fmtQty, todayISO } from "@/lib/format";
import { productionBatchAccessError } from "@/lib/scoping";
import { EPS, num, parseOr422, r3 } from "./issueGates";
import { unmarkBayConsumptionTx } from "./productionFlow";
import { reverseProductionVarianceTx } from "./productionVariance";

const OUTPUT_REFS = ["PRODUCTION_IN", "PRODUCTION_REWORK_IN"] as const;
const CONSUME_REFS = ["PRODUCTION_CONSUME", "PRODUCTION_REWORK_CONSUME"] as const;
const TX_OPTS = { timeout: 30_000, maxWait: 10_000 };

const cancelSchema = z.object({
  reason: z.preprocess(
    (v) => (v === null || v === undefined ? "" : v),
    z.string({ error: "must be text" }).trim()
      .min(3, "is required (at least 3 characters) to cancel a production batch")
      .max(500, "must be at most 500 characters"),
  ),
});

export type CancelCheck = {
  id: number;
  number: string;
  status: string;
  /** The batch can be cancelled by someone (subject to `needsManager`). */
  cancellable: boolean;
  /** A completed batch is cancelled by reversal and needs an Admin / Manager. */
  needsManager: boolean;
  /** Why it cannot be cancelled now (empty when it can). */
  blockers: string[];
  /** Stock rows the reversal would post. */
  reversal: { itemId: number; itemCode: string; warehouseId: number; warehouseCode: string; direction: "OUT" | "IN"; qty: number }[];
};

type BatchForCancel = {
  id: number; number: string; status: string; itemId: number; jobcardId: number | null; completedAt: Date | null;
  qtyProduced: unknown; qtyRejected: unknown; reworkOfBatchId: number | null;
  jobcard: { id: number; number: string; status: string; assignedOperatorId: number | null; projectEngineerId: number | null; qtyProduced: unknown; qtyRejected: unknown } | null;
};

async function loadBatch(db: DbClient, id: number): Promise<BatchForCancel | null> {
  return db.productionBatch.findUnique({
    where: { id },
    select: {
      id: true, number: true, status: true, itemId: true, jobcardId: true, completedAt: true, qtyProduced: true, qtyRejected: true, reworkOfBatchId: true,
      jobcard: { select: { id: true, number: true, status: true, assignedOperatorId: true, projectEngineerId: true, qtyProduced: true, qtyRejected: true } },
    },
  });
}

/** Net stock the batch posted per item and store: > 0 came in (output), < 0 went out (consumption). */
async function batchPostings(db: DbClient, batchId: number): Promise<CancelCheck["reversal"]> {
  const rows = await db.stockLedger.groupBy({
    by: ["itemId", "warehouseId"],
    where: { refId: batchId, refType: { in: [...OUTPUT_REFS, ...CONSUME_REFS] } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  const nets = rows
    .map((r) => ({ itemId: r.itemId, warehouseId: r.warehouseId, net: r3(num(r._sum.qtyIn) - num(r._sum.qtyOut)) }))
    .filter((r) => Math.abs(r.net) > EPS);
  if (!nets.length) return [];
  const items = new Map((await db.item.findMany({ where: { id: { in: [...new Set(nets.map((n) => n.itemId))] } }, select: { id: true, code: true } })).map((i) => [i.id, i.code]));
  const whs = new Map((await db.warehouse.findMany({ where: { id: { in: [...new Set(nets.map((n) => n.warehouseId))] } }, select: { id: true, code: true } })).map((w) => [w.id, w.code]));
  return nets
    .map((n) => ({
      itemId: n.itemId, itemCode: items.get(n.itemId) ?? `#${n.itemId}`,
      warehouseId: n.warehouseId, warehouseCode: whs.get(n.warehouseId) ?? `#${n.warehouseId}`,
      direction: n.net > 0 ? ("OUT" as const) : ("IN" as const), qty: Math.abs(n.net),
    }))
    // Output first: when the finished goods are gone nothing else is posted.
    .sort((a, b) => (a.direction === b.direction ? a.itemCode.localeCompare(b.itemCode) : a.direction === "OUT" ? -1 : 1));
}

/** Reasons a COMPLETED batch cannot be reversed (empty when it can). */
async function completedBlockers(db: DbClient, b: BatchForCancel): Promise<string[]> {
  const out: string[] = [];
  const rework = await db.productionBatch.findFirst({
    where: { reworkOfBatchId: b.id, status: { not: "CANCELLED" } },
    orderBy: { id: "asc" },
    select: { number: true },
  });
  if (rework) out.push(`${b.number} has rework batch ${rework.number} — cancel the rework batch first`);
  if (b.jobcard?.status === "COMPLETED") {
    out.push(`Work order ${b.jobcard.number} is completed — revert it (Admin / Manager) before cancelling its batch`);
  }
  const lot = await db.inventoryLot.findFirst({
    where: { OR: [{ productionBatchId: b.id }, { sourceType: "PRODUCTION", sourceId: b.id }] },
    select: { lotNo: true },
  });
  const consumedLot = lot ? null : await db.lotMovement.findFirst({
    where: { refId: b.id, refType: { in: [...CONSUME_REFS] }, lotId: { not: null } },
    select: { lot: { select: { lotNo: true } } },
  });
  const lotNo = lot?.lotNo ?? consumedLot?.lot?.lotNo ?? null;
  if (lotNo) out.push(`Lots were recorded for ${b.number} (lot ${lotNo}) — void or return its lots first`);
  // A gate QC (auto-created or staged) owns the batch's output once it exists: a decided one has
  // (or will have) posted its disposition, and a pending one would later release or scrap stock
  // the reversal already took back out of QC hold. Either way the batch is settled through QC.
  const qc = await db.qualityCheck.findFirst({
    where: { productionBatchId: b.id, OR: [{ autoCreated: true }, { stage: { not: null } }] },
    // FAIL / PASS sort before PENDING: a decided check is named first.
    orderBy: [{ result: "asc" }, { id: "asc" }],
    select: { number: true, result: true, dispositionPostedAt: true },
  });
  if (qc && (qc.result !== "PENDING" || qc.dispositionPostedAt)) {
    out.push(`Quality check ${qc.number} already decided ${b.number} (${qc.result.toLowerCase()}) — the batch can no longer be reversed`);
  } else if (qc) {
    out.push(`Quality check ${qc.number} is still open for ${b.number} — its output waits in QC hold; decide it through quality instead of cancelling the batch`);
  }
  return out;
}

/** GET /production/:id/cancel-check — what a cancel would do, and why it can't (for the detail page). */
export async function productionCancelCheck(id: number, user: SessionUser, db: DbClient = prisma): Promise<CancelCheck> {
  const b = await loadBatch(db, id);
  if (!b) throw new HttpError("Production batch not found", 404);
  const denied = await productionBatchAccessError(user, b, db);
  if (denied) throw new HttpError(((await denied.json().catch(() => ({}))) as { error?: string }).error ?? "Not allowed", denied.status);
  const base = { id: b.id, number: b.number, status: b.status };
  if (b.status === "CANCELLED") return { ...base, cancellable: false, needsManager: false, blockers: [`${b.number} is already cancelled`], reversal: [] };
  if (b.status !== "COMPLETED") return { ...base, cancellable: true, needsManager: false, blockers: [], reversal: [] };
  const blockers = await completedBlockers(db, b);
  return { ...base, cancellable: blockers.length === 0, needsManager: true, blockers, reversal: await batchPostings(db, b.id) };
}

export async function cancelProductionBatch(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parseOr422(cancelSchema, body, { reason: "A reason" });
  const result = await prisma.$transaction(async (tx) => {
    const b = await loadBatch(tx, id);
    if (!b) throw new HttpError("Production batch not found", 404);
    const denied = await productionBatchAccessError(user, b, tx);
    if (denied) throw denied;
    if (b.status === "CANCELLED") throw new HttpError(`${b.number} is already cancelled`, 409);

    if (b.status === "PLANNED" || b.status === "IN_PROGRESS") {
      const claim = await tx.productionBatch.updateMany({
        where: { id, status: b.status },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
      });
      if (claim.count !== 1) throw new HttpError(`${b.number} changed while cancelling — reload it`, 409);
      await audit(user.email, "CANCEL", "ProductionBatch", id, tx, {
        userId: user.id, details: { number: b.number, from: b.status, to: "CANCELLED", reason },
      });
      return { id, status: "CANCELLED", from: b.status, reversed: [] as CancelCheck["reversal"] };
    }

    if (b.status !== "COMPLETED") throw new HttpError(`${b.number} is ${b.status.toLowerCase()} — it can't be cancelled`, 409);
    if (!isManager(user)) throw new HttpError("Only an Admin or Manager can cancel a completed production batch (its stock is reversed)", 403);
    const today = businessDay();
    // Never before the completion day (a completion entered for a later day is reversed on that day).
    const day = b.completedAt && todayISO(b.completedAt) > todayISO(today) ? new Date(`${todayISO(b.completedAt)}T00:00:00.000Z`) : today;
    await assertBooksOpen(day, tx);
    const blockers = await completedBlockers(tx, b);
    if (blockers.length) throw new HttpError(blockers[0], 409);

    const claim = await tx.productionBatch.updateMany({
      where: { id, status: "COMPLETED" },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
    });
    if (claim.count !== 1) throw new HttpError(`${b.number} changed while cancelling — reload it`, 409);

    const reversal = await batchPostings(tx, b.id);
    const note = `Production batch ${b.number} cancelled: ${reason}`.slice(0, 500);
    for (const r of reversal) {
      if (r.direction === "OUT") {
        try {
          // Finished goods promised to another document (a sales-order hold) are "used" too.
          await assertAvailable(tx, { itemId: r.itemId, warehouseId: r.warehouseId, qty: r.qty, label: r.itemCode });
          await postMovement({
            itemId: r.itemId, warehouseId: r.warehouseId, date: day, refType: "PRODUCTION_CANCEL_OUT", refId: b.id, refNo: b.number, qtyOut: r.qty, notes: note,
          }, tx);
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            throw new HttpError(`${b.number} cannot be cancelled: ${error.message} — the finished goods were already used`, 409);
          }
          throw error;
        }
      } else {
        await postMovement({
          itemId: r.itemId, warehouseId: r.warehouseId, date: day, refType: "PRODUCTION_CANCEL_IN", refId: b.id, refNo: b.number, qtyIn: r.qty, notes: note,
        }, tx);
      }
    }

    // Undo what the completion did beyond stock: the bay issue-slip marks and the variance journal.
    const bayUnmarked = await unmarkBayConsumptionTx(tx, { id: b.id, jobcardId: b.jobcardId });
    const varianceReversal = await reverseProductionVarianceTx(tx, { number: b.number }, day, reason);

    let jobcard: { number: string; qtyProduced: number; qtyRejected: number } | null = null;
    if (b.jobcard) {
      const fresh = await tx.jobcard.findUniqueOrThrow({ where: { id: b.jobcard.id }, select: { number: true, qtyProduced: true, qtyRejected: true } });
      const qtyProduced = Math.max(0, r3(num(fresh.qtyProduced) - num(b.qtyProduced)));
      const qtyRejected = Math.max(0, r3(num(fresh.qtyRejected) - num(b.qtyRejected)));
      await tx.jobcard.update({ where: { id: b.jobcard.id }, data: { qtyProduced, qtyRejected } });
      jobcard = { number: fresh.number, qtyProduced, qtyRejected };
    }
    await audit(user.email, "CANCEL", "ProductionBatch", id, tx, {
      userId: user.id,
      details: {
        number: b.number, from: "COMPLETED", to: "CANCELLED", reason, reversalDay: todayISO(day),
        reversed: reversal.map((r) => `${r.direction === "OUT" ? "-" : "+"}${fmtQty(r.qty)} ${r.itemCode} @ ${r.warehouseCode}`),
        ...(jobcard ? { jobcard } : {}),
        ...(bayUnmarked.length ? { bayUnmarked: bayUnmarked.map((m) => `${m.slipNo}: ${fmtQty(m.qty)}`) } : {}),
        ...(varianceReversal ? { productionVarianceReversal: varianceReversal.number } : {}),
      },
    });
    return { id, status: "CANCELLED", from: "COMPLETED", reversed: reversal };
  }, TX_OPTS);
  return ok(result);
}
