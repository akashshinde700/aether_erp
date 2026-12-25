/**
 * Supplier scorecard: quality (QC acceptance on GRNs), on-time delivery (GRN date vs the PO's
 * expected date) and returns (purchase-return value vs received value) over a rolling window.
 * `scoreVendor` is pure; `vendorScorecard` loads the data with the client it is given, so this
 * module has no runtime Prisma import.
 */
import type { DbClient } from "./db";

export const VENDOR_SCORE_WEIGHTS = { quality: 0.5, delivery: 0.35, returns: 0.15 } as const;
/** Fewer receipts than this give no overall score (too little history to judge). */
export const VENDOR_SCORE_MIN_RECEIPTS = 3;

export type VendorRisk = "LOW" | "MEDIUM" | "HIGH";

export type VendorScore = {
  windowDays: number;
  receipts: number;
  /** 0–1, null when there is nothing to measure. */
  quality: number | null;
  delivery: number | null;
  returns: number | null;
  /** Weighted 0–1 score, only when there are enough receipts. */
  score: number | null;
  risk: VendorRisk | null;
  enough: boolean;
  details: {
    acceptedQty: number;
    rejectedQty: number;
    qcPass: number;
    qcDecided: number;
    onTime: number;
    withExpectedDate: number;
    avgDaysLate: number | null;
    receivedValue: number;
    returnedValue: number;
  };
};

type ScoreGrn = {
  date: Date;
  po?: { expectedDate: Date | null } | null;
  lines: { qty: unknown; qtyAccepted: unknown; qtyRejected: unknown; rate: unknown }[];
  qualityChecks: { result: string }[];
};
type ScoreReturn = { subtotal: unknown };

const n = (v: unknown) => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const DAY = 86400000;

export function riskOf(score: number | null): VendorRisk | null {
  if (score === null) return null;
  if (score >= 0.8) return "LOW";
  if (score >= 0.6) return "MEDIUM";
  return "HIGH";
}

/** Date-only comparison (documents are stored at UTC midnight of their business day). */
function dayOf(d: Date): number {
  return Math.floor(d.getTime() / DAY);
}

export function scoreVendor(grns: ScoreGrn[], returns: ScoreReturn[], windowDays = 365): VendorScore {
  let acceptedQty = 0;
  let rejectedQty = 0;
  let qcPass = 0;
  let qcDecided = 0;
  let onTime = 0;
  let withExpectedDate = 0;
  let lateDays = 0;
  let lateCount = 0;
  let receivedValue = 0;
  for (const g of grns) {
    for (const l of g.lines) {
      acceptedQty += n(l.qtyAccepted);
      rejectedQty += n(l.qtyRejected);
      receivedValue += n(l.qty) * n(l.rate);
    }
    for (const qc of g.qualityChecks) {
      if (qc.result === "PASS" || qc.result === "FAIL") {
        qcDecided += 1;
        if (qc.result === "PASS") qcPass += 1;
      }
    }
    const expected = g.po?.expectedDate;
    if (expected) {
      withExpectedDate += 1;
      const late = dayOf(g.date) - dayOf(expected);
      if (late <= 0) onTime += 1;
      else {
        lateDays += late;
        lateCount += 1;
      }
    }
  }
  const returnedValue = returns.reduce((s, r) => s + n(r.subtotal), 0);
  const inspected = acceptedQty + rejectedQty;
  const quality = inspected > 0 ? acceptedQty / inspected : qcDecided > 0 ? qcPass / qcDecided : null;
  const delivery = withExpectedDate > 0 ? onTime / withExpectedDate : null;
  const returnsScore = receivedValue > 0 ? Math.max(0, 1 - returnedValue / receivedValue) : null;

  const parts: [number | null, number][] = [
    [quality, VENDOR_SCORE_WEIGHTS.quality],
    [delivery, VENDOR_SCORE_WEIGHTS.delivery],
    [returnsScore, VENDOR_SCORE_WEIGHTS.returns],
  ];
  const usable = parts.filter((p): p is [number, number] => p[0] !== null);
  const weight = usable.reduce((s, [, w]) => s + w, 0);
  const enough = grns.length >= VENDOR_SCORE_MIN_RECEIPTS;
  const score = enough && weight > 0 ? r3(usable.reduce((s, [v, w]) => s + v * w, 0) / weight) : null;

  return {
    windowDays,
    receipts: grns.length,
    quality: quality === null ? null : r3(quality),
    delivery: delivery === null ? null : r3(delivery),
    returns: returnsScore === null ? null : r3(returnsScore),
    score,
    risk: riskOf(score),
    enough,
    details: {
      acceptedQty: r3(acceptedQty),
      rejectedQty: r3(rejectedQty),
      qcPass,
      qcDecided,
      onTime,
      withExpectedDate,
      avgDaysLate: lateCount ? Math.round((lateDays / lateCount) * 10) / 10 : null,
      receivedValue: Math.round(receivedValue * 100) / 100,
      returnedValue: Math.round(returnedValue * 100) / 100,
    },
  };
}

/** Scorecard for one supplier over the last `windowDays` days (cancelled GRNs/returns ignored). */
export async function vendorScorecard(db: DbClient, partyId: number, asOf: Date = new Date(), windowDays = 365): Promise<VendorScore> {
  const since = new Date(asOf.getTime() - windowDays * DAY);
  const [grns, returns] = await Promise.all([
    db.gRN.findMany({
      where: { partyId, date: { gte: since }, status: { not: "CANCELLED" } },
      select: {
        date: true,
        po: { select: { expectedDate: true } },
        lines: { select: { qty: true, qtyAccepted: true, qtyRejected: true, rate: true } },
        qualityChecks: { select: { result: true } },
      },
    }),
    db.purchaseReturn.findMany({
      where: { partyId, date: { gte: since }, status: { in: ["APPROVED", "PROCESSED"] } },
      select: { subtotal: true },
    }),
  ]);
  return scoreVendor(grns, returns, windowDays);
}
