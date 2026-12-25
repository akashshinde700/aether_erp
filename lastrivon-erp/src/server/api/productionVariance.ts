/**
 * Round 3 · B10 financeCore: the optional production variance journal of a batch completion.
 *
 * Production moves value inside Stock 1300 without a journal (lib/journal.ts). The valued quantity
 * on hand still changes on completion: the output comes in at its valuation rate and the materials
 * go out at theirs. With Company.postProductionVariance on (default off), completeProductionBatch
 * books that difference so GL 1300 keeps matching the valued stock:
 *   variance = good output × itemValuationRate(output item) − Σ consumed × itemValuationRate(material)
 *   > 0  Dr Stock 1300 / Cr Production Variance 5150;  < 0  Dr 5150 / Cr 1300;  |variance| < ₹0.01: none.
 * The whole good output is valued, also when it waits in QC hold (WH-QC) or in lot quarantine: it is
 * stock from the moment it is posted, and a later QC scrap writes it off through 5060. Rejected
 * output never enters stock, so the material it used stays in the variance.
 *
 * Final-QC rework (review fix): the disposition takes the rejected pieces out of stock
 * (QC_REWORK_OUT, a quantity move without a journal) and hands them to the rework batch it makes.
 * Those pieces are an input of that rework batch, so its variance consumes them at the output rate
 * (reworkInputFromStock); otherwise their value would stay in GL 1300 after they left the stock
 * ledger and come back a second time with the rework output. A rework batch made through
 * POST /production/:id/rework reworks the legacy rejected quantity, which never entered stock: no
 * such input.
 *
 * A cancel of a COMPLETED batch mirrors its stock rows; reverseProductionVarianceTx mirrors its
 * variance journal the same way (for the cancel handler, productionCancel.ts).
 */
import type { DbClient } from "@/lib/db";
import { parseAuditDetails } from "@/lib/auditTrail";
import { autoJournalProductionVariance, itemValuationRate, postJournal } from "@/lib/journal";

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

export type ProductionVarianceInput = {
  /** Batch number, for the narration. */
  number: string;
  /** True for a rework batch (narration only). */
  rework?: boolean;
  /** Output item and the good quantity posted into stock. */
  itemId: number;
  qtyProduced: number;
  /** Material actually consumed (posted out of stock); zero lines may be left out. */
  consumed: readonly { itemId: number; qty: number }[];
  /**
   * Rework batches only: pieces of the output item a final-QC disposition took out of stock for this
   * batch (reworkInputFromStock). They are consumed at the output rate. Default 0.
   */
  reworkInputQty?: number;
  /** The completion day (the day stock moved). */
  date: Date;
};

export type ProductionVarianceLine = { itemId: number; qty: number; rate: number; value: number };

export type ProductionVarianceValues = {
  outputRate: number;
  outputValue: number;
  consumedValue: number;
  /** outputValue − consumedValue, rounded to 2 decimals. */
  variance: number;
  /** Consumption per item (quantities summed over lines), the reworked pieces included. */
  consumed: ProductionVarianceLine[];
  /** Reworked pieces of the output item taken back out of stock (0 for every other completion). */
  reworkInputQty: number;
};

export type ProductionVarianceResult = ProductionVarianceValues & {
  /** The posted journal; null when |variance| < ₹0.01. */
  journal: { id: number; number: string } | null;
};

/** Output and consumed values of a completion at itemValuationRate (one rate lookup per item). */
export async function productionVarianceValues(db: DbClient, input: ProductionVarianceInput): Promise<ProductionVarianceValues> {
  const rates = new Map<number, number>();
  const rateOf = async (itemId: number): Promise<number> => {
    let rate = rates.get(itemId);
    if (rate === undefined) {
      rate = await itemValuationRate(itemId, db);
      rates.set(itemId, rate);
    }
    return rate;
  };
  const qtyByItem = new Map<number, number>();
  const add = (itemId: number, raw: unknown) => {
    const qty = Number(raw);
    if (!Number.isFinite(qty) || !(qty > 0)) return;
    qtyByItem.set(itemId, r3((qtyByItem.get(itemId) ?? 0) + qty));
  };
  for (const c of input.consumed) add(c.itemId, c.qty);
  const reworkInputQty = r3(Number(input.reworkInputQty ?? 0) > 0 ? Number(input.reworkInputQty) : 0);
  // The reworked pieces are consumed like material, at the output item's own rate.
  add(input.itemId, reworkInputQty);
  const consumed: ProductionVarianceLine[] = [];
  for (const [itemId, qty] of qtyByItem) {
    const rate = await rateOf(itemId);
    consumed.push({ itemId, qty, rate, value: r2(qty * rate) });
  }
  const produced = Number(input.qtyProduced) > 0 ? Number(input.qtyProduced) : 0;
  const outputRate = produced > 0 || reworkInputQty > 0 ? await rateOf(input.itemId) : 0;
  const outputValue = r2(produced * outputRate);
  const consumedValue = r2(consumed.reduce((s, l) => s + l.value, 0));
  return { outputRate, outputValue, consumedValue, variance: r2(outputValue - consumedValue), consumed, reworkInputQty };
}

/**
 * Pieces of its own item a rework batch takes back out of stock: what a final-QC disposition took out
 * of its source batch's output (QC_REWORK_OUT rows, refId = the source batch, no journal) and handed to
 * this batch. Such a batch is recognised by its CREATE_REWORK audit, which names the deciding QC
 * (createReworkBatchTx); it reworks its planned quantity of them, capped at what left stock. A batch
 * made through POST /production/:id/rework reworks the legacy rejected quantity (never in stock): 0.
 */
export async function reworkInputFromStock(
  db: DbClient,
  batch: { id: number; itemId: number; reworkOfBatchId: number | null; qtyPlanned: unknown },
): Promise<number> {
  if (!batch.reworkOfBatchId) return 0;
  const created = await db.auditLog.findFirst({
    where: { entity: "ProductionBatch", entityId: batch.id, action: "CREATE_REWORK" },
    orderBy: { id: "asc" },
    select: { details: true },
  });
  const details = parseAuditDetails(created?.details);
  const qc = details && typeof details === "object" ? (details as Record<string, unknown>).qualityCheck : null;
  if (typeof qc !== "string" || !qc) return 0;
  const out = await db.stockLedger.aggregate({
    where: { refId: batch.reworkOfBatchId, itemId: batch.itemId, refType: "QC_REWORK_OUT" },
    _sum: { qtyOut: true, qtyIn: true },
  });
  const tookOut = r3(Number(out._sum.qtyOut ?? 0) - Number(out._sum.qtyIn ?? 0));
  const planned = r3(Number(batch.qtyPlanned ?? 0));
  return Math.max(0, Math.min(Number.isFinite(planned) ? planned : 0, tookOut));
}

/**
 * Value the completion and post its variance journal (skipped below ₹0.01). Call it inside the
 * completion transaction, after the stock rows, and only while Company.postProductionVariance is on.
 */
export async function postProductionVarianceTx(db: DbClient, input: ProductionVarianceInput): Promise<ProductionVarianceResult> {
  const values = await productionVarianceValues(db, input);
  const what = input.rework ? `Production ${input.number} (rework)` : `Production ${input.number}`;
  const narration = `${what} variance: output ${values.outputValue.toFixed(2)} vs consumed ${values.consumedValue.toFixed(2)}`;
  const je = await autoJournalProductionVariance(input.date, narration, values.variance, db);
  return { ...values, journal: je ? { id: je.id, number: je.number } : null };
}

/** Compact audit form of a variance result. */
export function productionVarianceDetails(v: ProductionVarianceResult): Record<string, unknown> {
  return {
    outputRate: v.outputRate,
    outputValue: v.outputValue,
    consumedValue: v.consumedValue,
    variance: v.variance,
    ...(v.reworkInputQty > 0 ? { reworkInputQty: v.reworkInputQty } : {}),
    journal: v.journal?.number ?? null,
  };
}

/** Narration prefixes of a batch's variance journal (plain and rework batches). */
const varianceNarrationPrefixes = (number: string) => [`Production ${number} variance:`, `Production ${number} (rework) variance:`];

/**
 * Reverse the variance journal of a cancelled COMPLETED batch: the exact mirror of the posted entry
 * (debits and credits swapped), dated `date` (the cancel's reversal day, the day its stock rows are
 * mirrored on) and linked through reversalOfId. Returns null when the batch has no variance journal
 * (the flag was off at completion, or |variance| < ₹0.01); an entry already reversed returns its
 * reversing entry, so a retry posts nothing twice. The books lock applies (postJournal). Call it
 * inside the cancel transaction.
 */
export async function reverseProductionVarianceTx(
  db: DbClient,
  batch: { number: string },
  date: Date,
  reason?: string | null,
): Promise<{ id: number; number: string } | null> {
  const original = await db.journalEntry.findFirst({
    where: {
      status: "POSTED",
      reversalOfId: null,
      OR: varianceNarrationPrefixes(batch.number).map((prefix) => ({ narration: { startsWith: prefix } })),
    },
    orderBy: { id: "asc" },
    include: { lines: { include: { account: { select: { code: true } } } }, reversedBy: { select: { id: true, number: true } } },
  });
  if (!original) return null;
  if (original.reversedBy) return original.reversedBy;
  const entry = await postJournal(
    date,
    `Production ${batch.number} variance reversed (batch cancelled)`,
    original.lines.map((l) => ({ accountCode: l.account.code, debit: Number(l.credit), credit: Number(l.debit), notes: l.notes ?? undefined })),
    db,
  );
  await db.journalEntry.update({
    where: { id: entry.id },
    data: { reversalOfId: original.id, reverseReason: `Production ${batch.number} cancelled${reason ? `: ${reason}` : ""}`.slice(0, 500) },
  });
  return { id: entry.id, number: entry.number };
}
