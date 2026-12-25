/**
 * PRODUCTION (FINAL) disposition branch of the QC gate — owned by B8b fgReceiptQc (edits only this
 * file; see the contract at the top of src/lib/qcGate.ts).
 *
 * What a decided final inspection means for the output of its production batch:
 * - Held output (gated items without lot / serial tracking: production/complete posted the good
 *   output into QC hold, WH-QC): the accepted quantity — and a rejected quantity accepted USE_AS_IS
 *   (concession) — moves to the finished store: QC_RELEASE_OUT from QC hold, QC_RELEASE_IN into the
 *   batch's finished store (else WH-FG).
 * - Output in place (lot / serial-tracked items, whose round-2 lot quarantine is the gate, or a batch
 *   that was completed outside the gate): accepted stock stays where it is.
 * - Rework: QC_REWORK_OUT (a quantity move, no journal: production is value-neutral) and a linked
 *   PLANNED rework batch (createReworkBatchTx, the same helper as POST /production/:id/rework).
 * - Scrap: QC_SCRAP_OUT, written off at the item's valuation rate (else its standard cost):
 *   Dr Inventory Adjustment 5060 / Cr Stock 1300. Scrap is not moved into a rejection store.
 * - The batch figures move from "QC pending" to accepted / rework / scrap; the work order's good
 *   quantity drops by what was reworked or scrapped (rework output adds it back); the QC row keeps
 *   the rework / scrap split; quarantined lots of the batch are released on PASS.
 *
 * The rejected quantity's split comes from QualityCheck.reworkQty / scrapQty (POST
 * /quality/:id/disposition), else from a single-valued rejectDisposition (REWORK / SCRAP / USE_AS_IS:
 * all of it). With neither, or RETURN_TO_VENDOR, the branch returns `pending` and the QC shows
 * "disposition pending" until the split is recorded. Every condition that can be checked up front
 * (stock in QC hold, lot overlay, rework materials, books lock, chart of accounts) is checked before
 * anything is written and turns into `pending` with the reason, never into an error, so recording the
 * decision itself always succeeds; the disposition is retried lazily (production complete / detail).
 *
 * Imports: types from ./types only (never ../qcGate: cycle); productionFlow imports ../qcGate, so it
 * is loaded lazily inside the branch.
 */
import type { NcrDisposition, Prisma } from "@prisma/client";
import { HttpError, audit } from "../api";
import { currentBalance, postMovement } from "../stock";
import { ACC, autoJournalStockValue, itemValuationRate } from "../journal";
import { assertBooksOpen } from "../controls";
import { effectiveKind } from "../warehouseKindMeta";
import { businessDay, fmtQty } from "../format";
import { releaseLotsForQualityCheck, untrackedQty } from "@/server/api/lots";
import type { QcBranchInput, QcBranchResult, QcDecidedQuantities, QcTx } from "./types";

const EPS = 0.0005;
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Stock rows a batch's good output was received with (refId = the batch). */
const OUTPUT_REFS = ["PRODUCTION_IN", "PRODUCTION_REWORK_IN"];
/** Store kinds output is never released into. */
const NOT_A_FINISHED_STORE = new Set(["QC_HOLD", "WIP", "REJECTED"]);
const REASON_MAX = 500;

/** Where a decided final inspection sends the inspected quantity. */
export type ProductionSplit = {
  /** Accepted quantity (released when it is held). */
  release: number;
  /** Rejected but accepted as is (concession): released like the accepted quantity. */
  useAsIs: number;
  /** Rejected, to a linked rework batch. */
  rework: number;
  /** Rejected, written off. */
  scrap: number;
};

export type ProductionSplitResult = { ok: true; split: ProductionSplit } | { ok: false; reason: string };

/**
 * The split of a decided final inspection. The rejected quantity goes by the recorded rework /
 * scrap quantities (any remainder needs the USE_AS_IS disposition), else by a single-valued
 * disposition; otherwise the disposition is still open.
 */
export function resolveProductionSplit(
  qty: Pick<QcDecidedQuantities, "accepted" | "rejected" | "rework" | "scrap" | "disposition">,
): ProductionSplitResult {
  const accepted = r3(Math.max(0, qty.accepted));
  const rejected = r3(Math.max(0, qty.rejected));
  const rework = r3(Math.max(0, qty.rework));
  const scrap = r3(Math.max(0, qty.scrap));
  if (rejected <= EPS) {
    if (rework + scrap > EPS) return { ok: false, reason: "Nothing was rejected, so there is nothing to rework or scrap" };
    return { ok: true, split: { release: accepted, useAsIs: 0, rework: 0, scrap: 0 } };
  }
  if (qty.disposition === "RETURN_TO_VENDOR") {
    return { ok: false, reason: "Return to vendor does not apply to own production — record the rework / scrap split, or accept it as is" };
  }
  if (rework + scrap > EPS) {
    if (rework + scrap > rejected + EPS) {
      return { ok: false, reason: `Rework (${fmtQty(rework)}) + scrap (${fmtQty(scrap)}) is more than the rejected quantity (${fmtQty(rejected)})` };
    }
    const rest = r3(rejected - rework - scrap);
    if (rest > EPS && qty.disposition !== "USE_AS_IS") {
      return { ok: false, reason: `${fmtQty(rest)} of the rejected ${fmtQty(rejected)} has no disposition — split all of it into rework and scrap, or accept the rest as is` };
    }
    return { ok: true, split: { release: accepted, useAsIs: rest > EPS ? rest : 0, rework, scrap } };
  }
  switch (qty.disposition) {
    case "REWORK":
      return { ok: true, split: { release: accepted, useAsIs: 0, rework: rejected, scrap: 0 } };
    case "SCRAP":
      return { ok: true, split: { release: accepted, useAsIs: 0, rework: 0, scrap: rejected } };
    case "USE_AS_IS":
      return { ok: true, split: { release: accepted, useAsIs: rejected, rework: 0, scrap: 0 } };
    default:
      return { ok: false, reason: `${fmtQty(rejected)} rejected still needs its disposition — record the rework / scrap split` };
  }
}

/** The reason recorded for a rejection: the last "Disposition: …" remark, else the remarks. */
export function dispositionReason(qc: { number: string; remarks: string | null }): string {
  const remarks = (qc.remarks ?? "").trim();
  const lines = remarks.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = /^Disposition:\s*(.+)$/i.exec(lines[i]);
    if (m?.[1]) return m[1].slice(0, REASON_MAX);
  }
  return (remarks || `Rejected at final inspection ${qc.number}`).slice(0, REASON_MAX);
}

/** The single-valued disposition that describes a split (for QualityCheck.rejectDisposition). */
export function dispositionForSplit(split: Pick<ProductionSplit, "useAsIs" | "rework" | "scrap">): NcrDisposition | null {
  if (split.useAsIs > EPS) return "USE_AS_IS";
  if (split.rework <= EPS && split.scrap <= EPS) return null;
  return split.rework >= split.scrap ? "REWORK" : "SCRAP";
}

const BATCH_SELECT = {
  id: true,
  number: true,
  status: true,
  date: true,
  completedAt: true,
  jobcardId: true,
  itemId: true,
  bomId: true,
  qtyPlanned: true,
  qtyProduced: true,
  qtyQcPending: true,
  qtyAccepted: true,
  qtyRework: true,
  qtyScrap: true,
  scrapReason: true,
  machineName: true,
  finishedWarehouseId: true,
  projectId: true,
  item: { select: { id: true, code: true, lotTracked: true, serialTracked: true, standardCost: true } },
  materials: { select: { itemId: true, qtyPlanned: true, bomItemId: true, bomPath: true } },
} as const satisfies Prisma.ProductionBatchSelect;
type BatchRow = Prisma.ProductionBatchGetPayload<{ select: typeof BATCH_SELECT }>;

type Store = { id: number; code: string };
const STORE_SELECT = { id: true, code: true, kind: true, isActive: true } as const;

/** The store a batch's output was received into (its first PRODUCTION_IN / PRODUCTION_REWORK_IN row). */
async function outputStore(tx: QcTx, batch: BatchRow): Promise<(Store & { kind: string }) | null> {
  const row = await tx.stockLedger.findFirst({
    where: { refId: batch.id, itemId: batch.itemId, refType: { in: OUTPUT_REFS }, qtyIn: { gt: 0 } },
    orderBy: { id: "asc" },
    select: { warehouse: { select: STORE_SELECT } },
  });
  if (!row) return null;
  return { id: row.warehouse.id, code: row.warehouse.code, kind: effectiveKind(row.warehouse) };
}

/** Where released output goes: the batch's finished store (if it is an active finished store), else WH-FG. */
async function releaseStore(tx: QcTx, batch: BatchRow): Promise<Store | null> {
  if (batch.finishedWarehouseId) {
    const w = await tx.warehouse.findUnique({ where: { id: batch.finishedWarehouseId }, select: STORE_SELECT });
    if (w && w.isActive && !NOT_A_FINISHED_STORE.has(effectiveKind(w))) return { id: w.id, code: w.code };
  }
  const fg = await tx.warehouse.findFirst({ where: { code: "WH-FG", isActive: true }, select: { id: true, code: true } });
  return fg ?? null;
}

const pending = (reason: string): QcBranchResult => ({ pending: true, reason });

/**
 * Why the scrap write-off (Dr 5060 / Cr 1300) cannot post, or null. Checked before any stock row is
 * written: postJournal refuses a missing, group or inactive account, and a refusal after the stock
 * rows would roll back the whole decision instead of leaving the disposition pending. A missing 5060
 * is fine (autoJournalStockValue creates it).
 */
async function scrapAccountsBlocker(tx: QcTx): Promise<string | null> {
  const rows = await tx.account.findMany({
    where: { code: { in: [ACC.Stock, ACC.InventoryAdjustment] } },
    select: { code: true, isGroup: true, isActive: true },
  });
  if (!rows.some((a) => a.code === ACC.Stock)) {
    return `The chart of accounts has no Stock account ${ACC.Stock} to write the scrap off against — seed the chart of accounts`;
  }
  const bad = rows.find((a) => a.isGroup || !a.isActive);
  return bad
    ? `Account ${bad.code} is ${bad.isGroup ? "a group" : "inactive"}, so the scrap write-off cannot post to it — fix the chart of accounts; the disposition posts on the next attempt`
    : null;
}

export async function postProductionDisposition(input: QcBranchInput): Promise<QcBranchResult> {
  const { tx, qc, user, qty } = input;
  const notes: string[] = [];

  if (!qc.productionBatchId) {
    // A final check raised on the work order itself (round-2 template inspection): nothing is held;
    // a pass releases the quarantined lots of the work order's batches (round-2 lots hook).
    const lotsReleased = qc.result === "PASS" ? await releaseLotsForQualityCheck(tx, qc.id, user) : [];
    if (lotsReleased.length) notes.push(`Lots released: ${lotsReleased.join(", ")}`);
    return { notes, lotsReleased, details: { productionBatch: null } };
  }

  const batch = await tx.productionBatch.findUnique({ where: { id: qc.productionBatchId }, select: BATCH_SELECT });
  if (!batch) return { notes: ["The inspected production batch no longer exists"], details: { productionBatchId: qc.productionBatchId } };
  if (batch.status !== "COMPLETED") {
    // Cancelled (its output was reversed) or not completed yet (nothing received): nothing to move.
    return { notes: [`${batch.number} is ${batch.status.toLowerCase()} — no output to dispose`], details: { batch: batch.number, status: batch.status } };
  }

  const resolved = resolveProductionSplit(qty);
  if (!resolved.ok) return pending(resolved.reason);
  const split = resolved.split;
  const inspected = qty.inspected ?? r3(qty.accepted + qty.rejected);
  const code = batch.item.code;
  const reason = dispositionReason(qc);

  // ── where the inspected quantity is ─────────────────────────────────────────────
  const held = r3(Math.max(0, num(batch.qtyQcPending)));
  const taken = r3(Math.min(inspected, held)); // the part of this QC still counted as "QC pending"
  const received = await outputStore(tx, batch);
  const hold = received && received.kind === "QC_HOLD" ? received : null;
  const target = await releaseStore(tx, batch);
  const fromHold = hold ? taken : 0;
  const outQty = r3(split.rework + split.scrap);
  const outFromHold = r3(Math.min(outQty, fromHold));
  const releaseQty = r3(fromHold - outFromHold);
  const outFromPlace = r3(outQty - outFromHold);
  const reworkFromHold = r3(Math.min(split.rework, outFromHold));
  const scrapFromHold = r3(outFromHold - reworkFromHold);
  const reworkFromPlace = r3(split.rework - reworkFromHold);
  const scrapFromPlace = r3(split.scrap - scrapFromHold);
  const place: Store | null = hold ? target : received ? { id: received.id, code: received.code } : target;

  // ── checks before anything is written ───────────────────────────────────────────
  if (releaseQty > EPS && !target) {
    return pending("There is no active finished-goods store to release into — set the batch's finished store, or create WH-FG");
  }
  if (hold && fromHold > EPS) {
    const inHold = r3(await currentBalance(batch.itemId, hold.id, tx));
    if (inHold + EPS < fromHold) {
      return pending(`Only ${fmtQty(inHold)} ${code} is in ${hold.code}, but ${qc.number} disposes ${fmtQty(fromHold)} of ${batch.number} — bring the held stock back first`);
    }
  }
  if (outFromPlace > EPS) {
    if (!place) return pending(`No store holds the output of ${batch.number} to take the rejected ${fmtQty(outFromPlace)} ${code} out of`);
    const there = r3(await currentBalance(batch.itemId, place.id, tx));
    if (there + EPS < outFromPlace) {
      return pending(`Only ${fmtQty(there)} ${code} is in ${place.code}; ${fmtQty(outFromPlace)} rejected by ${qc.number} has to come out of it`);
    }
    if (batch.item.lotTracked || batch.item.serialTracked) {
      const { untracked } = await untrackedQty(tx, batch.itemId, place.id);
      if (untracked + EPS < outFromPlace) {
        return pending(`${fmtQty(r3(outFromPlace - Math.max(0, untracked)))} of the ${fmtQty(outFromPlace)} ${code} rejected by ${qc.number} is recorded in lots in ${place.code} — adjust those lots down (Lots → adjust) first; the disposition posts on the next attempt`);
      }
    }
  }
  const completedDay = batch.completedAt ? new Date(`${batch.completedAt.toISOString().slice(0, 10)}T00:00:00.000Z`) : null;
  const today = businessDay();
  const day = completedDay && completedDay.getTime() > today.getTime() ? completedDay : today;
  try {
    await assertBooksOpen(day, tx);
  } catch (error) {
    if (error instanceof HttpError) return pending(error.message);
    throw error;
  }

  const flow = split.rework > EPS ? await import("@/server/api/productionFlow") : null;
  let reworkPlan: Awaited<ReturnType<NonNullable<typeof flow>["planReworkMaterials"]>> = [];
  if (flow) {
    try {
      reworkPlan = await flow.planReworkMaterials(tx, batch, split.rework);
    } catch (error) {
      if (error instanceof HttpError) return pending(`The rework batch cannot be planned: ${error.message}`);
      throw error;
    }
    if (!reworkPlan.length) return pending(`No materials available for a rework batch of ${fmtQty(split.rework)} ${code}`);
  }

  let scrapRate = 0;
  let scrapValue = 0;
  if (split.scrap > EPS) {
    scrapRate = await itemValuationRate(batch.itemId, tx);
    if (!(scrapRate > 0)) scrapRate = num(batch.item.standardCost);
    scrapValue = r2(split.scrap * scrapRate);
    if (scrapValue >= 0.01) {
      const blocked = await scrapAccountsBlocker(tx);
      if (blocked) return pending(blocked);
    }
  }

  // ── postings ────────────────────────────────────────────────────────────────────
  const base = { itemId: batch.itemId, date: day, refId: batch.id, refNo: batch.number };
  if (hold && target && releaseQty > EPS) {
    const what = split.useAsIs > EPS ? ` (${fmtQty(split.useAsIs)} accepted as is)` : "";
    await postMovement({ ...base, warehouseId: hold.id, refType: "QC_RELEASE_OUT", qtyOut: releaseQty, notes: `${qc.number}: released to ${target.code}${what}` }, tx);
    await postMovement({ ...base, warehouseId: target.id, refType: "QC_RELEASE_IN", qtyIn: releaseQty, notes: `${qc.number}: released from ${hold.code}${what}` }, tx);
    notes.push(`${fmtQty(releaseQty)} ${code} released from ${hold.code} to ${target.code}`);
  } else if (split.release + split.useAsIs > EPS) {
    notes.push(`${fmtQty(r3(split.release + split.useAsIs))} ${code} accepted${place ? ` in ${place.code}` : ""}`);
  }

  let reworkBatch: { id: number; number: string; qtyPlanned: number } | null = null;
  if (split.rework > EPS && flow) {
    if (hold && reworkFromHold > EPS) {
      await postMovement({ ...base, warehouseId: hold.id, refType: "QC_REWORK_OUT", qtyOut: reworkFromHold, notes: `${qc.number}: to rework · ${reason}`.slice(0, 500) }, tx);
    }
    if (place && reworkFromPlace > EPS) {
      await postMovement({ ...base, warehouseId: place.id, refType: "QC_REWORK_OUT", qtyOut: reworkFromPlace, notes: `${qc.number}: to rework · ${reason}`.slice(0, 500) }, tx);
    }
    reworkBatch = await flow.createReworkBatchTx(tx, batch, split.rework, `Final inspection ${qc.number}: ${reason}`, user, {
      date: day,
      materials: reworkPlan,
      qualityCheck: { id: qc.id, number: qc.number },
    });
    notes.push(`${fmtQty(split.rework)} ${code} to rework batch ${reworkBatch.number}`);
  }

  let journalNo: string | null = null;
  if (split.scrap > EPS) {
    if (hold && scrapFromHold > EPS) {
      await postMovement({ ...base, warehouseId: hold.id, refType: "QC_SCRAP_OUT", qtyOut: scrapFromHold, notes: `${qc.number}: scrapped · ${reason}`.slice(0, 500) }, tx);
    }
    if (place && scrapFromPlace > EPS) {
      await postMovement({ ...base, warehouseId: place.id, refType: "QC_SCRAP_OUT", qtyOut: scrapFromPlace, notes: `${qc.number}: scrapped · ${reason}`.slice(0, 500) }, tx);
    }
    if (scrapValue >= 0.01) {
      const je = await autoJournalStockValue(
        day,
        `Final inspection ${qc.number}: ${fmtQty(split.scrap)} ${code} of ${batch.number} scrapped`,
        -scrapValue,
        ACC.InventoryAdjustment,
        tx,
      );
      journalNo = je?.number ?? null;
    }
    notes.push(`${fmtQty(split.scrap)} ${code} scrapped${scrapValue >= 0.01 ? ` (written off ${scrapValue.toFixed(2)}${journalNo ? `, ${journalNo}` : ""})` : ""}`);
  }

  // ── figures ─────────────────────────────────────────────────────────────────────
  const acceptedDelta = r3(taken - outQty);
  const scrapNote = split.scrap > EPS ? `${qc.number}: ${reason}` : null;
  await tx.productionBatch.update({
    where: { id: batch.id },
    data: {
      qtyQcPending: { decrement: taken },
      qtyAccepted: acceptedDelta >= 0 ? { increment: acceptedDelta } : { decrement: -acceptedDelta },
      ...(split.rework > EPS ? { qtyRework: { increment: split.rework } } : {}),
      ...(split.scrap > EPS ? { qtyScrap: { increment: split.scrap } } : {}),
      ...(scrapNote ? { scrapReason: [batch.scrapReason, scrapNote].filter(Boolean).join("\n").slice(-1000) } : {}),
    },
  });
  if (batch.jobcardId && outQty > EPS) {
    await tx.jobcard.update({
      where: { id: batch.jobcardId },
      data: { qtyProduced: { decrement: outQty }, qtyRejected: { increment: outQty } },
    });
  }
  if (num(qc.reworkQty) !== split.rework || num(qc.scrapQty) !== split.scrap) {
    await tx.qualityCheck.update({ where: { id: qc.id }, data: { reworkQty: split.rework, scrapQty: split.scrap } });
  }

  const lotsReleased = qc.result === "PASS" ? await releaseLotsForQualityCheck(tx, qc.id, user) : [];
  if (lotsReleased.length) notes.push(`Lots released: ${lotsReleased.join(", ")}`);

  const details = {
    batch: batch.number,
    inspected,
    ...split,
    held: taken,
    holdWarehouse: hold?.code ?? null,
    releasedTo: hold && releaseQty > EPS ? target?.code ?? null : null,
    released: hold ? releaseQty : 0,
    ...(reworkBatch ? { reworkBatch: reworkBatch.number } : {}),
    ...(split.scrap > EPS ? { scrapRate, scrapValue, journal: journalNo } : {}),
    reason: split.rework + split.scrap + split.useAsIs > EPS ? reason : null,
  };
  await audit(user.email, "QC_DISPOSITION", "ProductionBatch", batch.id, tx, { userId: user.id, details: { qualityCheck: qc.number, result: qc.result, ...details } });
  return { notes, lotsReleased, details };
}
