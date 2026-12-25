/**
 * Production batch completion (POST /production/:id/complete) and linked rework
 * (POST /production/:id/rework). Round 1/2 rules, plus round 3 · B8b fgReceiptQc.
 *
 * Completion: one transaction.
 * - Round-1/2 rules, word for word: actual consumption is required for every material line, with a
 *   reason when it differs from plan; good output goes into stock and the legacy `qtyRejected` does
 *   not (no notes needed; it stays reworkable through the rework route); an `outputReason` is
 *   required when good + rejected exceeds the planned quantity; consumption and output are value
 *   transfers inside Stock 1300 (no journal); the jobcard's qtyProduced / qtyRejected go up.
 * - Scrap: an optional `qtyScrap` (≤ qtyRejected) writes off part of the rejected quantity (it never
 *   entered stock, so nothing is posted) and needs a `scrapReason` (422). Scrapped pieces are no
 *   longer reworkable.
 * - Operation sequence (Company.enforceOperationSequence): every operation of the work order must be
 *   COMPLETED or SKIPPED, and a completed operation that needs inspection must have cleared its
 *   in-process QC, before its output is received (409 {code: "OPERATIONS_OPEN"}).
 * - Over-production (always on, like the create cap): for a batch that is not a rework batch, the
 *   good output received on the work order's non-rework batches of its own item may not pass
 *   qtyOrdered × (1 + Company.productionTolerancePct / 100); a batch without a work order (or of a
 *   sub-assembly item) is measured against its own plan. Good output that QC later scrapped does not
 *   count (it has to be made again). An Admin / Manager may go over with `overrideReason` (the output
 *   variance reason is accepted as one); everyone else gets 422 {code: "OVER_PRODUCTION"}.
 * - Bay reconciliation: material consumed from the shop-floor bay (WH-BAY) is marked consumed, FIFO,
 *   on the open (ISSUED) issue-slip lines of the batch's work order (IssueSlipLine.qtyConsumed), so
 *   issue-slips/consume never consumes it a second time.
 * - Final QC gate (Company.enforceQcGate and Item.qcRequired):
 *   - items without lot / serial tracking: the good output goes into QC hold (WH-QC,
 *     ensureSpecialWarehouse("QC_HOLD")) instead of the finished store; qtyQcPending = good;
 *   - lot / serial-tracked items keep posting to the finished store; their round-2 lots start in
 *     QUARANTINE, which is the gate (QC hold would break the lot ledger);
 *   - either way a PENDING FINAL gate QC is raised (productionBatchId, inspectedQty = good) and the
 *     QC_SIGNOFF holders are notified. The QC's disposition (src/lib/qcGate/production.ts) releases,
 *     reworks or scraps the held output.
 *   Items outside the gate: qtyAccepted = good.
 * - Decided final QCs of the work order whose disposition is still pending are posted first, best
 *   effort (pull-based: a failure is logged and retried later).
 *
 * Rework: the route keeps its round-2 guard and labels; the batch itself is made by
 * createReworkBatchTx, which the PRODUCTION disposition branch also uses for QC-rejected output.
 */
import type { NcrDisposition, Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, ok, optionalStr } from "@/lib/api";
import { can } from "@/lib/permissions";
import { postMovement } from "@/lib/stock";
import { explodeBom } from "@/lib/bom";
import { nextNumber } from "@/lib/numbering";
import { productionBatchAccessError } from "@/lib/scoping";
import { assertBooksOpen, getControls, type Controls } from "@/lib/controls";
import { effectiveKind, ensureSpecialWarehouse } from "@/lib/warehouseKind";
import { grantHolders } from "@/lib/grants";
import { notifyUsers } from "@/lib/notify";
import { businessDay, fmtQty } from "@/lib/format";
import { blockerMessage, blockers as sequenceBlockers, type SequenceBlocker } from "@/lib/opSequence";
import {
  QC_DERIVED_LABELS,
  QC_GATE_SELECT,
  assertCanSignOff,
  createGateCheck,
  decidedQuantities,
  isGateCheck,
  isNcrDisposition,
  postQcDisposition,
  qcDerivedStatus,
  qcSourceBranch,
  type QcDispositionOutcome,
} from "@/lib/qcGate";
import { dispositionForSplit, resolveProductionSplit, type ProductionSplit } from "@/lib/qcGate/production";
import { loadSequenceOps } from "./operationEntries";
import { optText, parseOr422, tolerancePct, toleranceFactor } from "./issueGates";
import { qualityAccessError } from "./qualitySource";
import { requireWarehouse } from "./helpers";
import { postProductionVarianceTx, productionVarianceDetails, reworkInputFromStock } from "./productionVariance";

const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const TX_OPTS = { timeout: 30_000, maxWait: 10_000 };

/** Stock rows of a batch's own output and consumption. */
export const PRODUCTION_OUTPUT_REFS = ["PRODUCTION_IN", "PRODUCTION_REWORK_IN"] as const;
export const PRODUCTION_CONSUME_REFS = ["PRODUCTION_CONSUME", "PRODUCTION_REWORK_CONSUME"] as const;
/** Rows the final-QC disposition takes out of a batch's held output (refId = the batch). */
export const QC_OUT_REFS = ["QC_REWORK_OUT", "QC_SCRAP_OUT"] as const;

/** Where gate QCs (auto-created or staged) live; legacy manual checks never match. */
export const GATE_QC_WHERE = { OR: [{ autoCreated: true }, { stage: { not: null } }] } satisfies Prisma.QualityCheckWhereInput;

/** A refusal that carries machine-readable fields ({error, code, ...extra}). */
export class ProductionGateError extends HttpError {
  readonly code: string;
  readonly extra: Record<string, unknown>;
  constructor(message: string, status: number, code: string, extra: Record<string, unknown> = {}) {
    super(message, status);
    this.name = "ProductionGateError";
    this.code = code;
    this.extra = extra;
  }
}

function gateErrorResponse(error: ProductionGateError): Response {
  return NextResponse.json({ error: error.message, code: error.code, ...error.extra }, { status: error.status });
}

function recordField(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = body[key];
  return isRecord(value) ? value : {};
}

function quantity(value: unknown, label: string, allowZero = false): number {
  if (value === undefined || value === null || value === "") return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed === 0)) {
    throw new HttpError(`${label} must be ${allowZero ? "a non-negative" : "a positive"} number`, 422);
  }
  return Math.round(parsed * 1000) / 1000;
}

async function activeWarehouse(tx: DbClient, id: number | null, fallbackCode: string) {
  if (id) {
    const warehouse = await tx.warehouse.findFirst({ where: { id, isActive: true } });
    if (!warehouse) throw new HttpError("Select an active warehouse", 422);
    return warehouse;
  }
  return requireWarehouse(fallbackCode, tx);
}

/** Optional non-negative quantity: blank → 0. */
const optQty = z.preprocess(
  (v) => (v === undefined || v === null || v === "" ? 0 : typeof v === "string" ? Number(v.trim()) : v),
  z.number({ error: "must be a number" }).min(0, "cannot be negative"),
).transform((n) => r3(n));

const completeExtraSchema = z.object({
  qtyScrap: optQty,
  scrapReason: optText(500),
  overrideReason: optText(500),
});
const COMPLETE_LABELS: Record<string, string> = { qtyScrap: "Scrap quantity", scrapReason: "Scrap reason", overrideReason: "Over-production reason" };

/* ═════════════════════════ shared figures ═════════════════════════ */

/** Σ scrap posted by the decided gate QCs of each batch (QC scrap of good output; not completion scrap). */
export async function qcScrapByBatch(db: DbClient, batchIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const ids = [...new Set(batchIds)].filter((x) => Number.isSafeInteger(x) && x > 0);
  if (!ids.length) return out;
  const rows = await db.qualityCheck.groupBy({
    by: ["productionBatchId"],
    where: { productionBatchId: { in: ids }, dispositionPostedAt: { not: null }, ...GATE_QC_WHERE },
    _sum: { scrapQty: true },
  });
  for (const r of rows) if (r.productionBatchId) out.set(r.productionBatchId, r3(num(r._sum.scrapQty)));
  return out;
}

export type CompletionCap = {
  /** JOBCARD: the work order's ordered quantity; BATCH: the batch's own plan (no work order, or a sub-assembly). */
  basis: "JOBCARD" | "BATCH";
  jobcardNo: string | null;
  /** The quantity the cap is measured against (jobcard qtyOrdered, or the batch qtyPlanned). */
  qtyOrdered: number;
  /** Good output already received on the other completed non-rework batches (less what QC scrapped). */
  alreadyGood: number;
  tolerancePct: number;
  /** qtyOrdered × (1 + tolerance). */
  cap: number;
  /** Most good output this batch may still report without an override. */
  maxGood: number;
};

type CapBatch = {
  id: number;
  itemId: number;
  qtyPlanned: unknown;
  reworkOfBatchId: number | null;
  jobcard: { id: number; number: string; qtyOrdered: unknown; itemId: number | null } | null;
};

/**
 * The over-production cap a batch completes under; null for rework batches (their output replaces
 * rejected pieces and never counts).
 */
export async function completionCapFor(db: DbClient, batch: CapBatch, controls: Pick<Controls, "productionTolerancePct">): Promise<CompletionCap | null> {
  if (batch.reworkOfBatchId) return null;
  const pct = tolerancePct(controls);
  const factor = toleranceFactor(controls);
  const jc = batch.jobcard;
  const ordered = jc ? r3(num(jc.qtyOrdered)) : 0;
  if (jc && ordered > EPS && (!jc.itemId || jc.itemId === batch.itemId)) {
    const rows = await db.productionBatch.findMany({
      where: { jobcardId: jc.id, id: { not: batch.id }, status: "COMPLETED", reworkOfBatchId: null, ...(jc.itemId ? { itemId: jc.itemId } : {}) },
      select: { id: true, qtyProduced: true },
    });
    const scrapped = await qcScrapByBatch(db, rows.map((r) => r.id));
    const alreadyGood = r3(rows.reduce((s, r) => s + Math.max(0, num(r.qtyProduced) - (scrapped.get(r.id) ?? 0)), 0));
    const cap = r3(ordered * factor);
    return { basis: "JOBCARD", jobcardNo: jc.number, qtyOrdered: ordered, alreadyGood, tolerancePct: pct, cap, maxGood: Math.max(0, r3(cap - alreadyGood)) };
  }
  const planned = r3(num(batch.qtyPlanned));
  const cap = r3(planned * factor);
  return { basis: "BATCH", jobcardNo: jc?.number ?? null, qtyOrdered: planned, alreadyGood: 0, tolerancePct: pct, cap, maxGood: cap };
}

/** Operations that still hold the work order's output back (not done, or waiting on in-process QC). */
export async function openOperationsFor(db: DbClient, jobcardId: number): Promise<SequenceBlocker[]> {
  const ops = await loadSequenceOps(db, jobcardId);
  if (!ops.length) return [];
  return sequenceBlockers({ id: -1, sequence: Number.MAX_SAFE_INTEGER }, ops);
}

/** The refusal text when a work order's operations are still open at completion. */
export function operationsOpenMessage(jobcardNo: string, list: readonly SequenceBlocker[]): string {
  return `Finish the operations of ${jobcardNo} before receiving its output — ${blockerMessage(list)}`;
}

/* ═════════════════════════ bay reconciliation ═════════════════════════ */

export type BayMark = { lineId: number; slipId: number; slipNo: string; itemId: number; qty: number };

/** The shop-floor bay store issue slips post into (WH-BAY), if configured. */
export async function bayWarehouseId(db: DbClient): Promise<number | null> {
  return (await db.warehouse.findFirst({ where: { code: "WH-BAY" }, select: { id: true } }))?.id ?? null;
}

/** Open (ISSUED) issue-slip lines of a work order, oldest slip first (the FIFO order). */
export async function openBayLines(db: DbClient, jobcardId: number, itemIds: number[]) {
  if (!itemIds.length) return [];
  const rows = await db.issueSlipLine.findMany({
    where: { itemId: { in: [...new Set(itemIds)] }, slip: { jobcardId, status: "ISSUED" } },
    orderBy: [{ slip: { date: "asc" } }, { slipId: "asc" }, { id: "asc" }],
    select: { id: true, slipId: true, itemId: true, qty: true, qtyConsumed: true, qtyReturned: true, slip: { select: { number: true } } },
  });
  return rows.map((l) => ({ ...l, open: Math.max(0, r3(num(l.qty) - num(l.qtyConsumed) - num(l.qtyReturned))) }));
}

/**
 * Mark material a batch consumed from the bay as consumed on the work order's open issue-slip lines,
 * FIFO, up to what is still open on each line. Material beyond what the slips hold open (moved into
 * the bay another way) is not marked. Returns the marks.
 */
export async function markBayConsumptionTx(
  tx: DbClient,
  input: { jobcardId: number | null; bayWarehouseId: number | null; consumed: { itemId: number; warehouseId: number; qty: number }[] },
): Promise<BayMark[]> {
  if (!input.jobcardId || !input.bayWarehouseId) return [];
  const need = new Map<number, number>();
  for (const c of input.consumed) {
    if (c.warehouseId !== input.bayWarehouseId || !(c.qty > EPS)) continue;
    need.set(c.itemId, r3((need.get(c.itemId) ?? 0) + c.qty));
  }
  if (!need.size) return [];
  const marks: BayMark[] = [];
  for (const l of await openBayLines(tx, input.jobcardId, [...need.keys()])) {
    const left = need.get(l.itemId) ?? 0;
    if (left <= EPS || l.open <= EPS) continue;
    const take = r3(Math.min(l.open, left));
    await tx.issueSlipLine.update({ where: { id: l.id }, data: { qtyConsumed: { increment: take } } });
    need.set(l.itemId, r3(left - take));
    marks.push({ lineId: l.id, slipId: l.slipId, slipNo: l.slip.number, itemId: l.itemId, qty: take });
  }
  return marks;
}

/**
 * Undo the bay marks of a batch whose completion is reversed (for the production cancel): the bay
 * material the batch consumed is taken off the work order's open issue-slip lines again, newest
 * line first, never below zero. Slips already consumed (closed) are left as they are.
 */
export async function unmarkBayConsumptionTx(tx: DbClient, batch: { id: number; jobcardId: number | null }): Promise<BayMark[]> {
  if (!batch.jobcardId) return [];
  const bay = await bayWarehouseId(tx);
  if (!bay) return [];
  const rows = await tx.stockLedger.groupBy({
    by: ["itemId"],
    where: { refId: batch.id, warehouseId: bay, refType: { in: [...PRODUCTION_CONSUME_REFS] } },
    _sum: { qtyOut: true },
  });
  const need = new Map(rows.map((r) => [r.itemId, r3(num(r._sum.qtyOut))] as const).filter(([, q]) => q > EPS));
  if (!need.size) return [];
  const lines = await tx.issueSlipLine.findMany({
    where: { itemId: { in: [...need.keys()] }, qtyConsumed: { gt: 0 }, slip: { jobcardId: batch.jobcardId, status: "ISSUED" } },
    orderBy: [{ slip: { date: "desc" } }, { slipId: "desc" }, { id: "desc" }],
    select: { id: true, slipId: true, itemId: true, qtyConsumed: true, slip: { select: { number: true } } },
  });
  const out: BayMark[] = [];
  for (const l of lines) {
    const left = need.get(l.itemId) ?? 0;
    const marked = r3(num(l.qtyConsumed));
    if (left <= EPS || marked <= EPS) continue;
    const take = r3(Math.min(marked, left));
    await tx.issueSlipLine.update({ where: { id: l.id }, data: { qtyConsumed: r3(marked - take) } });
    need.set(l.itemId, r3(left - take));
    out.push({ lineId: l.id, slipId: l.slipId, slipNo: l.slip.number, itemId: l.itemId, qty: take });
  }
  return out;
}

/* ═════════════════════════ dispositions (pull-based) ═════════════════════════ */

export type SettledDisposition = { qcId: number; outcome: QcDispositionOutcome["status"] | "ERROR"; reason?: string };

/**
 * Post the disposition of every decided gate QC of these batches whose disposition is still pending,
 * each in its own transaction. Best effort: an error is logged and returned, never thrown.
 */
export async function settleProductionDispositions(batchIds: number[], user: SessionUser): Promise<SettledDisposition[]> {
  const ids = [...new Set(batchIds)].filter((x) => Number.isSafeInteger(x) && x > 0);
  if (!ids.length) return [];
  const qcs = await prisma.qualityCheck.findMany({
    where: { productionBatchId: { in: ids }, result: { not: "PENDING" }, dispositionPostedAt: null, ...GATE_QC_WHERE },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  const out: SettledDisposition[] = [];
  for (const qc of qcs) {
    try {
      const outcome = await prisma.$transaction((tx) => postQcDisposition(tx, qc.id, user), TX_OPTS);
      out.push({ qcId: qc.id, outcome: outcome.status, ...(outcome.status === "PENDING" ? { reason: outcome.reason } : {}) });
    } catch (error) {
      console.error(`[fgReceiptQc] disposition of quality check #${qc.id} could not be posted:`, error);
      out.push({ qcId: qc.id, outcome: "ERROR", reason: error instanceof HttpError ? error.message : "The disposition could not be posted yet" });
    }
  }
  return out;
}

/* ═════════════════════════ completion ═════════════════════════ */

export async function completeProductionBatch(
  id: number,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  const consumedMap = recordField(body, "consumed");
  const warehouseMap = recordField(body, "warehouses");
  const reasonMap = recordField(body, "consumptionReasons");

  // Pull-based: decided final QCs of the same work order whose disposition is still pending.
  const head = await prisma.productionBatch.findUnique({
    where: { id },
    select: { id: true, jobcardId: true, status: true, jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } } },
  });
  if (head && ["PLANNED", "IN_PROGRESS"].includes(head.status) && !(await productionBatchAccessError(user, head))) {
    const related = head.jobcardId
      ? (await prisma.productionBatch.findMany({ where: { jobcardId: head.jobcardId, status: "COMPLETED" }, select: { id: true } })).map((b) => b.id)
      : [];
    if (related.length) await settleProductionDispositions(related, user);
  }

  type Done = { qualityCheck: { id: number; number: string } | null; hold: { id: number; code: string } | null; itemCode: string; good: number; number: string; bayMarks: BayMark[] };
  let done: Done;
  try {
    done = await prisma.$transaction(async (tx) => {
      const batch = await tx.productionBatch.findUnique({
        where: { id },
        include: {
          materials: true,
          item: { select: { id: true, code: true, name: true, qcRequired: true, lotTracked: true, serialTracked: true } },
          jobcard: { select: { id: true, number: true, assignedOperatorId: true, projectEngineerId: true, qtyOrdered: true, itemId: true } },
        },
      });
      if (!batch) throw new HttpError("Production batch not found", 404);
      const denied = await productionBatchAccessError(user, batch, tx);
      if (denied) throw denied;
      if (!["PLANNED", "IN_PROGRESS"].includes(batch.status)) throw new HttpError(`Production batch is already ${batch.status}`, 409);
      if (!batch.materials.length) {
        throw new HttpError("Production completion requires at least one material line; an empty BOM cannot create finished output without consumption", 422);
      }

      const qtyProduced = body.qtyProduced === undefined || body.qtyProduced === ""
        ? Number(batch.qtyPlanned)
        : quantity(body.qtyProduced, "Good produced quantity");
      const qtyRejected = body.qtyRejected === undefined || body.qtyRejected === ""
        ? 0
        : quantity(body.qtyRejected, "Rejected quantity", true);
      if (qtyProduced <= 0) throw new HttpError("Good produced quantity must be greater than zero", 422);
      const outputReason = optionalStr(body.outputReason);
      if (Math.round((qtyProduced + qtyRejected - Number(batch.qtyPlanned)) * 1000) / 1000 > 0 && !outputReason) {
        throw new HttpError("Explain the output variance when good + rejected quantity exceeds planned quantity", 422);
      }

      // Round 3: scrap of the rejected quantity (never in stock: nothing to post).
      const extra = parseOr422(completeExtraSchema, body, COMPLETE_LABELS);
      const qtyScrap = extra.qtyScrap;
      if (qtyScrap > qtyRejected + EPS) {
        throw new HttpError(`Scrap quantity (${fmtQty(qtyScrap)}) cannot be more than the rejected quantity (${fmtQty(qtyRejected)})`, 422);
      }
      if (qtyScrap > EPS && (!extra.scrapReason || extra.scrapReason.length < 3)) {
        throw new HttpError("Give the scrap reason (at least 3 characters) for the scrapped quantity", 422);
      }

      const controls = await getControls(tx);
      // Round 3: under the operation-sequence flag the work order's operations must be done first.
      if (controls.enforceOperationSequence && batch.jobcard) {
        const open = await openOperationsFor(tx, batch.jobcard.id);
        if (open.length) {
          throw new ProductionGateError(operationsOpenMessage(batch.jobcard.number, open), 409, "OPERATIONS_OPEN", {
            blockers: open.map((b) => ({ sequence: b.sequence, processName: b.processName, status: b.status, reason: b.reason, qcNumber: b.qcNumber })),
          });
        }
      }

      // Round 3: over-production cap on good output (rework batches are outside it).
      const cap = await completionCapFor(tx, batch, controls);
      let overRemark: string | null = null;
      let overProduction: Record<string, unknown> | null = null;
      if (cap && qtyProduced > cap.maxGood + EPS) {
        const after = r3(cap.alreadyGood + qtyProduced);
        const what = cap.basis === "JOBCARD"
          ? `${cap.jobcardNo} is for ${fmtQty(cap.qtyOrdered)}; with this batch ${fmtQty(after)} good would be received, above the cap of ${fmtQty(cap.cap)} (${fmtQty(cap.tolerancePct)}% tolerance; ${fmtQty(cap.alreadyGood)} already received)`
          : `${batch.number} is planned for ${fmtQty(cap.qtyOrdered)}; ${fmtQty(qtyProduced)} good is above the cap of ${fmtQty(cap.cap)} (${fmtQty(cap.tolerancePct)}% tolerance)`;
        const capFields = { cap: cap.cap, maxGood: cap.maxGood, alreadyGood: cap.alreadyGood, qtyOrdered: cap.qtyOrdered, tolerancePct: cap.tolerancePct };
        if (!isManager(user)) {
          throw new ProductionGateError(`Over-production: ${what} — ask an Admin or Manager to complete it with a reason`, 422, "OVER_PRODUCTION", capFields);
        }
        const reason = extra.overrideReason ?? outputReason;
        if (!reason || reason.length < 3) {
          throw new ProductionGateError(`Over-production: ${what} — give an over-production reason to override the cap`, 422, "OVER_PRODUCTION", capFields);
        }
        overRemark = `Over-production approved by ${user.name || user.email}: ${fmtQty(after)} good against ${fmtQty(cap.qtyOrdered)} (cap ${fmtQty(cap.cap)}). Reason: ${reason}`;
        overProduction = { ...capFields, after, reason };
      }

      const finishedWarehouse = await activeWarehouse(tx, Number(warehouseMap.finished) || batch.finishedWarehouseId, "WH-FG");
      // Round 3: the final QC gate. Lot / serial-tracked output stays in the finished store under
      // the round-2 lot quarantine; everything else waits in QC hold.
      const gateOn = controls.enforceQcGate && batch.item.qcRequired;
      const lotTracked = batch.item.lotTracked || batch.item.serialTracked;
      const hold = gateOn && !lotTracked ? await ensureSpecialWarehouse("QC_HOLD", tx) : null;
      const outputWarehouseId = hold?.id ?? finishedWarehouse.id;
      // Stock moves when production actually completes (entered date, else today's
      // IST business day), not on the batch's planning date.
      const completedOn = dateOf(body.date);
      await assertBooksOpen(completedOn, tx);
      const notes = [
        outputReason ? `${batch.notes ? `${batch.notes}\n` : ""}Output variance: ${outputReason}` : batch.notes,
        overRemark,
      ].filter(Boolean).join("\n") || null;
      const claim = await tx.productionBatch.updateMany({
        where: { id, status: { in: ["PLANNED", "IN_PROGRESS"] } },
        data: {
          status: "COMPLETED",
          completedAt: completedOn,
          qtyProduced,
          qtyRejected,
          finishedWarehouseId: finishedWarehouse.id,
          notes,
          qtyAccepted: gateOn ? 0 : qtyProduced,
          qtyQcPending: gateOn ? qtyProduced : 0,
          qtyScrap,
          scrapReason: qtyScrap > EPS ? extra.scrapReason : null,
        },
      });
      if (claim.count !== 1) throw new HttpError("Production batch was already completed", 409);

      if (qtyProduced > 0) {
        await postMovement({
          itemId: batch.itemId,
          warehouseId: outputWarehouseId,
          date: completedOn,
          refType: batch.reworkOfBatchId ? "PRODUCTION_REWORK_IN" : "PRODUCTION_IN",
          refId: batch.id,
          refNo: batch.number,
          qtyIn: qtyProduced,
          notes: [
            batch.reworkOfBatchId ? `Good output from rework of batch #${batch.reworkOfBatchId}` : null,
            hold ? `Held in ${hold.code} for final inspection` : null,
          ].filter(Boolean).join(" · ") || null,
        }, tx);
      }

      const consumedRows: { itemId: number; warehouseId: number; qty: number }[] = [];
      for (const material of batch.materials) {
        const raw = consumedMap[String(material.id)];
        if (raw === undefined || raw === null || raw === "") {
          throw new HttpError(`Enter actual consumed quantity for ${material.itemId}; planned quantity is not posted automatically`, 422);
        }
        const consumed = quantity(raw, "Actual consumed quantity", true);
        const planned = Number(material.qtyPlanned);
        const reason = optionalStr(reasonMap[String(material.id)]);
        if (Math.abs(consumed - planned) > 0.0005 && !reason) {
          throw new HttpError(`Reason is required when actual consumption differs from planned for material line #${material.id}`, 422);
        }
        const warehouseId = Number(warehouseMap[String(material.id)]) || material.warehouseId;
        const warehouse = await activeWarehouse(tx, warehouseId, "WH-RM");
        if (consumed > 0) {
          await postMovement({
            itemId: material.itemId,
            warehouseId: warehouse.id,
            date: completedOn,
            refType: batch.reworkOfBatchId ? "PRODUCTION_REWORK_CONSUME" : "PRODUCTION_CONSUME",
            refId: batch.id,
            refNo: batch.number,
            qtyOut: consumed,
            notes: [material.bomPath, reason].filter(Boolean).join(" · ") || null,
          }, tx);
          consumedRows.push({ itemId: material.itemId, warehouseId: warehouse.id, qty: consumed });
        }
        await tx.productionMaterial.update({
          where: { id: material.id },
          data: { qtyConsumed: consumed, warehouseId: warehouse.id, consumptionReason: reason },
        });
      }

      // Round 3: what came out of the bay is consumed on the work order's issue slips (FIFO).
      const bayMarks = await markBayConsumptionTx(tx, { jobcardId: batch.jobcardId, bayWarehouseId: await bayWarehouseId(tx), consumed: consumedRows });

      // Consumption and output are value transfers inside Stock (1300): no journal, unless
      // Company.postProductionVariance is on (round 3 · B10: output − consumed value, 1300 vs 5150).
      const variance = controls.postProductionVariance
        ? await postProductionVarianceTx(tx, {
          number: batch.number, rework: Boolean(batch.reworkOfBatchId), itemId: batch.itemId, qtyProduced, consumed: consumedRows, date: completedOn,
          // Pieces a final-QC disposition took out of stock for this rework batch are an input of it.
          reworkInputQty: await reworkInputFromStock(tx, batch),
        })
        : null;
      if (batch.jobcardId) {
        await tx.jobcard.update({
          where: { id: batch.jobcardId },
          data: { qtyProduced: { increment: qtyProduced }, qtyRejected: { increment: qtyRejected } },
        });
      }

      let qualityCheck: { id: number; number: string } | null = null;
      if (gateOn) {
        qualityCheck = await createGateCheck(tx, {
          stage: "FINAL",
          refType: "PRODUCTION",
          refNo: batch.number,
          date: completedOn,
          productionBatchId: batch.id,
          jobcardId: batch.jobcardId,
          inspectedQty: qtyProduced,
        }, user);
      }
      await audit(user.email, "COMPLETE_ACTUAL", "ProductionBatch", id, tx, {
        userId: user.id,
        details: {
          number: batch.number,
          qtyProduced,
          qtyRejected,
          ...(qtyScrap > EPS ? { qtyScrap, scrapReason: extra.scrapReason } : {}),
          outputWarehouse: hold?.code ?? finishedWarehouse.code,
          ...(qualityCheck ? { finalQc: qualityCheck.number, qtyQcPending: qtyProduced } : {}),
          ...(bayMarks.length ? { bayConsumption: bayMarks.map((m) => `${m.slipNo}#${m.lineId}: ${m.qty}`) } : {}),
          ...(overProduction ? { overProduction } : {}),
          ...(variance ? { productionVariance: productionVarianceDetails(variance) } : {}),
        },
      });
      return { qualityCheck, hold: hold ? { id: hold.id, code: hold.code } : null, itemCode: batch.item.code, good: qtyProduced, number: batch.number, bayMarks };
    }, TX_OPTS);
  } catch (error) {
    if (error instanceof ProductionGateError) return gateErrorResponse(error);
    throw error;
  }

  if (done.qualityCheck) {
    try {
      await notifyUsers(await grantHolders("QC_SIGNOFF"), {
        type: "INFO",
        title: `Final inspection ${done.qualityCheck.number} is waiting`,
        body: `${done.number}: ${fmtQty(done.good)} ${done.itemCode} ${done.hold ? `held in ${done.hold.code}` : "in lot quarantine"} until the final QC is decided`,
        link: `/quality/${done.qualityCheck.id}`,
      });
    } catch (error) {
      console.error("[fgReceiptQc] final-inspection notification failed:", error);
    }
  }
  return ok({
    id,
    qualityCheck: done.qualityCheck,
    holdWarehouse: done.hold?.code ?? null,
    bayConsumption: done.bayMarks,
  });
}

/* ═════════════════════════ rework ═════════════════════════ */

/** What a rework batch copies from its source batch. */
export type ReworkSource = {
  id: number;
  number: string;
  jobcardId: number | null;
  itemId: number;
  bomId: number | null;
  qtyPlanned: unknown;
  machineName: string | null;
  finishedWarehouseId: number | null;
  projectId: number | null;
  materials: { itemId: number; qtyPlanned: unknown; bomItemId: number | null; bomPath: string | null }[];
};

export type ReworkMaterial = Prisma.ProductionMaterialUncheckedCreateWithoutBatchInput;

/** Materials of a rework batch of `qty`: the BOM exploded for it, else the source's materials scaled. */
export async function planReworkMaterials(tx: DbClient, source: ReworkSource, qty: number): Promise<ReworkMaterial[]> {
  if (source.bomId) {
    const explosion = await explodeBom(source.bomId, qty, tx);
    return explosion.leaves.map((leaf) => ({
      itemId: leaf.itemId,
      qtyPlanned: leaf.qtyPlanned,
      qtyConsumed: 0,
      bomItemId: leaf.bomItemId,
      bomPath: leaf.bomPath,
    }));
  }
  const sourcePlanned = Number(source.qtyPlanned);
  if (!(sourcePlanned > 0)) return [];
  return source.materials.map((material) => ({
    itemId: material.itemId,
    qtyPlanned: Math.round((Number(material.qtyPlanned) / sourcePlanned) * qty * 1000) / 1000,
    qtyConsumed: 0,
    bomItemId: material.bomItemId,
    bomPath: material.bomPath,
  })).filter((material) => Number(material.qtyPlanned) > 0);
}

/**
 * Create a PLANNED rework batch of `qty` linked to `source` (reworkOfBatchId), inside the caller's
 * transaction. Callers validate the quantity: the rework route against the reworkable rejected
 * quantity, the final-QC disposition against its rework split.
 */
export async function createReworkBatchTx(
  tx: DbClient,
  source: ReworkSource,
  qty: number,
  reason: string,
  user: SessionUser,
  opts: { date?: Date; notes?: string | null; materials?: ReworkMaterial[]; qualityCheck?: { id: number; number: string } | null } = {},
): Promise<{ id: number; number: string; qtyPlanned: number }> {
  const qtyPlanned = r3(qty);
  if (!(qtyPlanned > 0)) throw new HttpError("Rework quantity must be a positive number", 422);
  const materials = opts.materials ?? (await planReworkMaterials(tx, source, qtyPlanned));
  if (!materials.length) throw new HttpError("No materials available for this rework batch", 422);
  const number = await nextNumber("PB", tx);
  const rework = await tx.productionBatch.create({
    data: {
      number,
      date: opts.date ?? businessDay(),
      jobcardId: source.jobcardId,
      itemId: source.itemId,
      bomId: source.bomId,
      status: "PLANNED",
      qtyPlanned,
      machineName: source.machineName,
      notes: opts.notes ?? null,
      finishedWarehouseId: source.finishedWarehouseId,
      projectId: source.projectId,
      reworkOfBatchId: source.id,
      reworkReason: reason,
      materials: { create: materials },
    },
    select: { id: true },
  });
  await audit(user.email, "CREATE_REWORK", "ProductionBatch", rework.id, tx, {
    userId: user.id,
    details: {
      number,
      reworkOf: source.number,
      qtyPlanned,
      reason,
      ...(opts.qualityCheck ? { qualityCheck: opts.qualityCheck.number } : {}),
    },
  });
  return { id: rework.id, number, qtyPlanned };
}

export type ReworkRoom = {
  /** Rejected at completion and not scrapped, plus QC-rejected output dispositioned for rework. */
  reworkable: number;
  /** Planned on non-cancelled rework batches already linked. */
  planned: number;
  remaining: number;
};

/** How much of a completed batch can still get a linked rework batch. */
export async function reworkRoomFor(
  db: DbClient,
  batch: { id: number; qtyRejected: unknown; qtyScrap: unknown; qtyRework: unknown },
): Promise<ReworkRoom> {
  const qcScrap = (await qcScrapByBatch(db, [batch.id])).get(batch.id) ?? 0;
  const scrappedAtCompletion = Math.max(0, r3(num(batch.qtyScrap) - qcScrap));
  const reworkable = r3(Math.max(0, num(batch.qtyRejected) - scrappedAtCompletion) + num(batch.qtyRework));
  const children = await db.productionBatch.findMany({
    where: { reworkOfBatchId: batch.id, status: { not: "CANCELLED" } },
    select: { qtyPlanned: true },
  });
  const planned = r3(children.reduce((sum, row) => sum + num(row.qtyPlanned), 0));
  return { reworkable, planned, remaining: Math.max(0, r3(reworkable - planned)) };
}

export async function reworkProductionBatch(
  id: number,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  const reason = optionalStr(body.reason ?? body.reworkReason);
  if (!reason) return bad("A production rework reason is required", 422);

  const created = await prisma.$transaction(async (tx) => {
    const source = await tx.productionBatch.findUnique({
      where: { id },
      include: {
        materials: true,
        jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } },
      },
    });
    if (!source) throw new HttpError("Production batch not found", 404);
    const denied = await productionBatchAccessError(user, source, tx);
    if (denied) throw denied;
    if (source.status !== "COMPLETED") throw new HttpError("Only a completed batch can have linked rework", 409);
    const room = await reworkRoomFor(tx, source);
    if (room.reworkable <= 0) throw new HttpError("This batch has no rejected quantity to rework", 422);

    const remaining = room.remaining;
    const qtyPlanned = body.qtyPlanned === undefined || body.qtyPlanned === ""
      ? remaining
      : quantity(body.qtyPlanned, "Rework quantity");
    if (qtyPlanned <= 0 || qtyPlanned > remaining + 0.0005) {
      throw new HttpError(`Rework quantity must be between 0 and ${remaining}`, 422);
    }
    return createReworkBatchTx(tx, source, qtyPlanned, reason, user, { date: dateOf(body.date), notes: optionalStr(body.notes) });
  }, TX_OPTS);
  return ok({ id: created.id, reworkOfBatchId: id }, 201);
}

/* ═════════════════════════ POST /quality/:id/disposition ═════════════════════════ */

const dispositionSchema = z.object({
  rejectDisposition: z.preprocess(
    (v) => (v === undefined || v === null || v === "" ? null : v),
    z.string({ error: "must be REWORK, SCRAP or USE_AS_IS" })
      .refine((v) => isNcrDisposition(v), "must be REWORK, SCRAP or USE_AS_IS")
      .nullable(),
  ).transform((v) => (v ? (v as NcrDisposition) : null)),
  reworkQty: optQty,
  scrapQty: optQty,
  reason: optText(500),
});
const DISPOSITION_LABELS: Record<string, string> = {
  rejectDisposition: "Disposition",
  reworkQty: "Rework quantity",
  scrapQty: "Scrap quantity",
  reason: "Reason",
};

/**
 * POST /quality/:id/disposition {rejectDisposition, reworkQty, scrapQty, reason} — record how the
 * rejected quantity of a decided gate QC is disposed, then post the disposition (QC_SIGNOFF, row
 * access of the QC). For a final inspection of production: the rework / scrap split (any remainder
 * needs USE_AS_IS), or a single disposition for all of it. For other sources: the disposition only
 * (their branches have no split). A QC whose disposition is still pending for another reason is
 * retried. 409 {code: "DISPOSITION_PENDING"} when the branch still cannot post (the split is kept).
 */
export async function recordQcDisposition(qcId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const head = await prisma.qualityCheck.findUnique({ where: { id: qcId }, select: QC_GATE_SELECT });
  if (!head) return bad("Quality check not found", 404);
  const denied = await qualityAccessError(user, head);
  if (denied) return denied;
  if (!isGateCheck(head)) return bad(`${head.number} is not a gate inspection; it has no disposition step`, 409);
  await assertCanSignOff(head, user);
  const input = parseOr422(dispositionSchema, body, DISPOSITION_LABELS);

  const result = await prisma.$transaction(async (tx) => {
    const qc = await tx.qualityCheck.findUnique({ where: { id: qcId }, select: QC_GATE_SELECT });
    if (!qc) throw new HttpError("Quality check not found", 404);
    if (qc.result === "PENDING") throw new HttpError(`${qc.number} is not decided yet — record its result first`, 409);
    if (qc.dispositionPostedAt) throw new HttpError(`The disposition of ${qc.number} is already posted`, 409);
    const branch = qcSourceBranch(qc);
    const qty = decidedQuantities(qc);
    const splitGiven = input.reworkQty > EPS || input.scrapQty > EPS;
    let recorded: { disposition: NcrDisposition | null; reworkQty: number; scrapQty: number } | null = null;

    if (qty.rejected > EPS && (splitGiven || input.rejectDisposition)) {
      if (input.rejectDisposition === "RETURN_TO_VENDOR" && branch === "PRODUCTION") {
        throw new HttpError("Return to vendor does not apply to own production — choose rework, scrap or use as is", 422);
      }
      if (splitGiven && branch !== "PRODUCTION") {
        throw new HttpError("A rework / scrap split applies to final inspections of production only — send the disposition alone", 422);
      }
      if (!input.reason || input.reason.length < 3) throw new HttpError("Give the reason for the disposition (at least 3 characters)", 422);
      let disposition = input.rejectDisposition;
      let reworkQty = 0;
      let scrapQty = 0;
      if (branch === "PRODUCTION") {
        let split: ProductionSplit;
        if (splitGiven) {
          // A remainder of the rejected quantity is allowed only when it is accepted as is.
          const probe = resolveProductionSplit({ ...qty, rework: input.reworkQty, scrap: input.scrapQty, disposition });
          if (!probe.ok) throw new HttpError(probe.reason, 422);
          split = probe.split;
          const keep = (disposition === "REWORK" && split.rework > EPS && split.useAsIs <= EPS)
            || (disposition === "SCRAP" && split.scrap > EPS && split.useAsIs <= EPS);
          if (!keep) disposition = dispositionForSplit(split);
        } else {
          const probe = resolveProductionSplit({ ...qty, rework: 0, scrap: 0, disposition });
          if (!probe.ok) throw new HttpError(probe.reason, 422);
          split = probe.split;
        }
        reworkQty = split.rework;
        scrapQty = split.scrap;
      }
      const remarks = [qc.remarks, `Disposition: ${input.reason}`].filter(Boolean).join("\n").slice(-2000);
      const claim = await tx.qualityCheck.updateMany({
        where: { id: qcId, dispositionPostedAt: null, result: { not: "PENDING" } },
        data: {
          rejectDisposition: disposition,
          ...(branch === "PRODUCTION" ? { reworkQty, scrapQty } : {}),
          remarks,
          ...(qc.decidedAt ? {} : { decidedById: user.id, decidedAt: new Date() }),
        },
      });
      if (claim.count !== 1) throw new HttpError(`${qc.number} changed while recording its disposition — reload it`, 409);
      recorded = { disposition, reworkQty, scrapQty };
    } else if (qty.rejected > EPS && qc.rejectDisposition === null && qc.reworkQty === null && qc.scrapQty === null) {
      throw new HttpError(`Give the rework / scrap quantities or a disposition for the ${fmtQty(qty.rejected)} rejected`, 422);
    } else if (splitGiven) {
      throw new HttpError("Nothing was rejected, so there is nothing to rework or scrap", 422);
    }

    const outcome = await postQcDisposition(tx, qcId, user);
    await audit(user.email, "DISPOSITION_RECORD", "QualityCheck", qcId, tx, {
      userId: user.id,
      details: { number: qc.number, branch, ...(recorded ?? { retry: true }), reason: input.reason, outcome: outcome.status, ...(outcome.status === "PENDING" ? { pendingReason: outcome.reason } : {}) },
    });
    return { number: qc.number, recorded, outcome };
  }, TX_OPTS);

  const { outcome } = result;
  if (outcome.status === "PENDING") {
    return NextResponse.json({ error: outcome.reason, code: "DISPOSITION_PENDING", qualityCheckId: qcId, recorded: result.recorded }, { status: 409 });
  }
  return ok({
    id: qcId,
    number: result.number,
    ...(result.recorded ? { rejectDisposition: result.recorded.disposition, reworkQty: result.recorded.reworkQty, scrapQty: result.recorded.scrapQty } : {}),
    disposition: outcome.status,
    notes: outcome.status === "POSTED" ? outcome.notes : [],
    lotsReleased: outcome.status === "POSTED" ? outcome.lotsReleased : [],
  });
}

/* ═════════════════════════ GET /production/:id/qc-status ═════════════════════════ */

export type ProductionQcRow = {
  id: number;
  number: string;
  stage: string | null;
  result: string;
  status: string;
  statusLabel: string;
  inspectedQty: number | null;
  acceptedQty: number | null;
  rejectedQty: number | null;
  reworkQty: number | null;
  scrapQty: number | null;
  rejectDisposition: string | null;
  decidedAt: Date | null;
  dispositionPostedAt: Date | null;
  /** Why the disposition cannot post yet (decided gate QCs whose disposition is pending). */
  pendingReason: string | null;
};

const dec = (v: unknown): number | null => (v === null || v === undefined ? null : r3(num(v)));

/** The batch's FG figures, its final QCs and how much can still be reworked (settles pending dispositions first). */
export async function productionQcStatus(batchId: number, user: SessionUser, opts: { settle?: boolean } = {}) {
  const head = await prisma.productionBatch.findUnique({
    where: { id: batchId },
    select: { id: true, jobcardId: true, jobcard: { select: { id: true, assignedOperatorId: true, projectEngineerId: true } } },
  });
  if (!head) throw new HttpError("Production batch not found", 404);
  const denied = await productionBatchAccessError(user, head);
  if (denied) throw denied;
  const settled = opts.settle && can(user.role, "production", "write") ? await settleProductionDispositions([batchId], user) : [];
  const failed = new Map(settled.filter((s) => s.reason).map((s) => [s.qcId, s.reason as string]));

  const batch = await prisma.productionBatch.findUniqueOrThrow({
    where: { id: batchId },
    select: {
      id: true, number: true, status: true, itemId: true, qtyPlanned: true, qtyProduced: true, qtyRejected: true,
      qtyQcPending: true, qtyAccepted: true, qtyRework: true, qtyScrap: true, scrapReason: true, reworkOfBatchId: true,
      finishedWarehouseId: true,
      item: { select: { code: true, qcRequired: true, lotTracked: true, serialTracked: true } },
      reworkBatches: { select: { id: true, number: true, status: true, qtyPlanned: true, qtyProduced: true }, orderBy: { id: "asc" } },
    },
  });
  const qcs = await prisma.qualityCheck.findMany({
    where: { productionBatchId: batchId },
    orderBy: { id: "asc" },
    select: QC_GATE_SELECT,
  });
  const out = await prisma.stockLedger.findFirst({
    where: { refId: batchId, itemId: batch.itemId, refType: { in: [...PRODUCTION_OUTPUT_REFS] }, qtyIn: { gt: 0 } },
    orderBy: { id: "asc" },
    select: { warehouse: { select: { id: true, code: true, kind: true } } },
  });
  const controls = await getControls();
  const rows: ProductionQcRow[] = qcs.map((qc) => {
    const status = qcDerivedStatus(qc);
    let pendingReason: string | null = null;
    if (status === "DISPOSITION_PENDING") {
      const probe = resolveProductionSplit(decidedQuantities(qc));
      pendingReason = failed.get(qc.id) ?? (probe.ok ? "Waiting to be posted" : probe.reason);
    }
    return {
      id: qc.id,
      number: qc.number,
      stage: qc.stage,
      result: qc.result,
      status,
      statusLabel: QC_DERIVED_LABELS[status],
      inspectedQty: dec(qc.inspectedQty),
      acceptedQty: dec(qc.acceptedQty),
      rejectedQty: dec(qc.rejectedQty),
      reworkQty: dec(qc.reworkQty),
      scrapQty: dec(qc.scrapQty),
      rejectDisposition: qc.rejectDisposition,
      decidedAt: qc.decidedAt,
      dispositionPostedAt: qc.dispositionPostedAt,
      pendingReason,
    };
  });
  const room = batch.status === "COMPLETED" ? await reworkRoomFor(prisma, batch) : { reworkable: 0, planned: 0, remaining: 0 };
  return {
    batch: {
      id: batch.id,
      number: batch.number,
      status: batch.status,
      itemCode: batch.item.code,
      qtyPlanned: r3(num(batch.qtyPlanned)),
      qtyProduced: r3(num(batch.qtyProduced)),
      qtyRejected: r3(num(batch.qtyRejected)),
      qtyQcPending: r3(num(batch.qtyQcPending)),
      qtyAccepted: r3(num(batch.qtyAccepted)),
      qtyRework: r3(num(batch.qtyRework)),
      qtyScrap: r3(num(batch.qtyScrap)),
      scrapReason: batch.scrapReason,
      reworkOfBatchId: batch.reworkOfBatchId,
    },
    gate: {
      enforced: controls.enforceQcGate,
      qcRequired: batch.item.qcRequired,
      lotTracked: batch.item.lotTracked || batch.item.serialTracked,
    },
    outputWarehouse: out ? { id: out.warehouse.id, code: out.warehouse.code, held: effectiveKind(out.warehouse) === "QC_HOLD" } : null,
    qualityChecks: rows,
    dispositionPending: rows.some((r) => r.status === "DISPOSITION_PENDING"),
    inspectionPending: rows.some((r) => r.status === "PENDING" || r.status === "UNDER_INSPECTION"),
    rework: room,
    reworkBatches: batch.reworkBatches.map((b) => ({ id: b.id, number: b.number, status: b.status, qtyPlanned: r3(num(b.qtyPlanned)), qtyProduced: r3(num(b.qtyProduced)) })),
    settled,
  };
}

/* ═════════════════════════ GET /production/:id/completion-info ═════════════════════════ */

/** What the completion form shows before posting: the QC gate, the over-production cap, open operations and bay stock. */
export async function productionCompletionInfo(batchId: number, user: SessionUser) {
  const batch = await prisma.productionBatch.findUnique({
    where: { id: batchId },
    select: {
      id: true, number: true, status: true, itemId: true, qtyPlanned: true, reworkOfBatchId: true, jobcardId: true, finishedWarehouseId: true,
      item: { select: { code: true, qcRequired: true, lotTracked: true, serialTracked: true } },
      jobcard: { select: { id: true, number: true, qtyOrdered: true, itemId: true, assignedOperatorId: true, projectEngineerId: true } },
      materials: { select: { id: true, itemId: true, qtyPlanned: true } },
    },
  });
  if (!batch) throw new HttpError("Production batch not found", 404);
  const denied = await productionBatchAccessError(user, batch);
  if (denied) throw denied;
  const controls = await getControls();
  const gated = controls.enforceQcGate && batch.item.qcRequired;
  const lotTracked = batch.item.lotTracked || batch.item.serialTracked;
  // Look the hold store up only (GET): production/complete creates WH-QC on first use.
  let holdCode: string | null = null;
  if (gated && !lotTracked) {
    const hold = (await prisma.warehouse.findFirst({ where: { kind: "QC_HOLD", isActive: true }, orderBy: { id: "asc" }, select: { code: true } }))
      ?? (await prisma.warehouse.findFirst({ where: { code: "WH-QC" }, select: { code: true } }));
    holdCode = hold?.code ?? "WH-QC";
  }
  const cap = await completionCapFor(prisma, batch, controls);
  const open = controls.enforceOperationSequence && batch.jobcard ? await openOperationsFor(prisma, batch.jobcard.id) : [];
  const bay = await bayWarehouseId(prisma);
  const lines = batch.jobcardId && bay ? await openBayLines(prisma, batch.jobcardId, batch.materials.map((m) => m.itemId)) : [];
  const openByItem = new Map<number, number>();
  for (const l of lines) openByItem.set(l.itemId, r3((openByItem.get(l.itemId) ?? 0) + l.open));
  return {
    id: batch.id,
    number: batch.number,
    status: batch.status,
    rework: Boolean(batch.reworkOfBatchId),
    gate: {
      enforced: controls.enforceQcGate,
      qcRequired: batch.item.qcRequired,
      gated,
      lotTracked,
      holdWarehouse: holdCode,
    },
    cap,
    canOverride: isManager(user),
    sequence: {
      enforced: controls.enforceOperationSequence,
      blocked: open.length > 0,
      message: open.length && batch.jobcard ? operationsOpenMessage(batch.jobcard.number, open) : null,
      blockers: open,
    },
    bay: {
      warehouseId: bay,
      openByMaterial: batch.materials.map((m) => ({ materialId: m.id, itemId: m.itemId, openOnSlips: openByItem.get(m.itemId) ?? 0 })),
    },
  };
}
